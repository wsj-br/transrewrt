---
name: Stop presets-check model flip-flops
overview: The presets-check job swaps the same preset slot between near-equal models on consecutive days, e.g. openrouter/standard goes gpt-oss-20b, deepseek-v4-flash, phi-4, gpt-oss-120b, phi-4, gpt-oss-20b between 2026-11-29 and 2026-12-06. The fix is to add stickiness to the policy path, make the logs say what actually changed, and cover it with tests.
todos:
  - id: stickiness
    content: "Add stickiness to selectPolicyPair.decide in presets/presets-check/selectReplacement.js: keep eligible current id on upgrades (quality: within min_delta; price: within ~25% of cheapest)"
    status: pending
  - id: unranked-keep
    content: Keep an available current id that is missing from ranked instead of swapping it, with a logged reason
    status: pending
  - id: honest-labels
    content: Label changes as upgrade only when index or price improves; include old score/price in formatChangeLine and REPLACE log in presets/presets-check/check.js
    status: pending
  - id: decision-trace
    content: Append per-run decision trace (current vs top 3 with index/price) to presets-check.log without needing --explain
    status: pending
  - id: tests
    content: Add regression tests in presets/presets-check/selectReplacement.test.js for two-day flip, min_delta boundary, over-cap/unavailable still replacing, unranked current kept
    status: pending
  - id: docs-changelog
    content: Fix README line 210 wording in presets/presets-check/README.md and add Unreleased Fixed entry in dev/CHANGELOG.md
    status: pending
  - id: verify
    content: Run pnpm test, dry-run --explain for openrouter/standard, check benchmark cache fetchedAt for the 7-day TTL hypothesis, then pnpm run lint
    status: pending
isProject: false
---

# Stop presets-check model flip-flops

## What the log shows (credit errors ignored, as requested)

- openrouter/standard (primary): gpt-oss-20b to deepseek-v4-flash-latest (11-29), to phi-4 (11-30), to gpt-oss-120b (12-02), back to phi-4 (12-05), back to gpt-oss-20b (12-06). Stable since 12-06.
- google/standard: gemini-2.5-flash-lite to gemma-4-31b-it (12-06). Same day as the openrouter swap.
- openai/standard: gpt-5.4-nano to gpt-5.6-luna, and gpt-5.4-mini to gpt-4.1-2025-04-14, both labelled "upgrade" (12-12). Second one is an older, dated model.
- openai/advanced: gpt-5.5-2026-04-23 to gpt-5.1 "over_cap" (12-21).
- cerebras and deepseek: the same candidate is swapped in three presets in one run, with different scores per preset (12-12, 12-21). Looks correct per preset profile.

## Root causes

1. Price profile has no stickiness. `standard` uses `profile: "price"`, `max_price: 3`, `quality_floor: 0.6` in [easy-mode-config/presets.json](easy-mode-config/presets.json) (around lines 118-124). In `comparePriceOrder` ([presets/presets-shared/suggestModels.js](presets/presets-shared/suggestModels.js), about lines 494-512), the #1 pick is the cheapest model above the quality floor. Small price or floor movements from the daily catalog refresh (OpenRouter returned 377, then 376 models) move #1 between cheap models.
2. Any change of #1 is an "upgrade". In `selectPolicyPair.decide` ([presets/presets-check/selectReplacement.js](presets/presets-check/selectReplacement.js), about lines 320-380), `desired = selected[0]` and `kind = "upgrade"` whenever the current id differs. Nothing compares the current model's index or price. The only gate, `allowsScoreReplacement`, just blocks unscored candidates. This explains the 12-05 swap of gpt-oss-120b (86.90) to phi-4 (71.20), labelled "upgrade".
3. `min_delta` is not used for the primary. In `selectSuggestRows` it only spaces the fallback. The UI describes it as the minimum index gap, so the primary ignores the setting.
4. Logs hide the reason. `formatChangeLine` in [presets/presets-check/check.js](presets/presets-check/check.js) (about line 198) prints only the new score, so a downgrade looks like an upgrade. The cron runs `node /app/lib/check.js` without `--explain`, so the candidate lists are never logged.
5. Current id not in the ranking gets swapped. `eligibleCatalog` drops `:free` routes for non-free profiles (about lines 240-242), and expiry or chat filters can also drop an id. If the current id is missing from `ranked`, `current` is null, so the swap happens even though the model is available.
6. Documentation mismatch. [presets/presets-check/README.md](presets/presets-check/README.md) line 210 says a slot is updated when "overtaken by a higher-ranked scored model", which the code does not do.
7. Possible trigger. The benchmark cache has a 7-day TTL (`BENCHMARK_CACHE_TTL_MS` in [src/shared/modelBenchmarks/benchmarkCache.js](src/shared/modelBenchmarks/benchmarkCache.js)). The 12-06 swaps are exactly 7 days after the first run. This is a hypothesis to check against `presets-model-benchmarks.json` `fetchedAt` values.

## Changes

- Stickiness in `selectPolicyPair.decide`: for `kind === "upgrade"`, keep the current id if it is still eligible.
  - Quality: keep if index is within `min_delta` (default 1.0) of the #1 index.
  - Price: keep if blended price is within a tolerance of the cheapest eligible model (proposed 25%) and it is still above the floor.
  - Replace only when unavailable, over cap, below floor, or missing from the ranking for a reason other than being unavailable.
- Keep an available current id that is missing from `ranked` (log the reason) instead of swapping it.
- Honest labels and logs: only label a change "upgrade" when the new pick improves index (quality) or lowers price (price). Otherwise use a neutral source such as "rebalance". Include the old score or price in `formatChangeLine` and the REPLACE line.
- Each run appends a compact decision trace to `presets-check.log` (current vs top 3 with index and price), even without `--explain`, so the next flip has its cause recorded.
- Tests in [presets/presets-check/selectReplacement.test.js](presets/presets-check/selectReplacement.test.js), extending the `selectPolicyPair` block:
  - Two-day regression: A is cheapest on day 1, B is cheapest by a tiny margin on day 2, so the result stays A.
  - Quality keeps the current id within `min_delta` and replaces it outside.
  - Over-cap, unavailable, and below-floor still replace.
  - Available but unranked current is kept.
- Docs: rewrite README line 210 to describe the real rule. Add an Unreleased "Fixed" line in [dev/CHANGELOG.md](dev/CHANGELOG.md) (English only, per AGENTS.md).

## Verification

- `pnpm test` (runs `presets/presets-check/*.test.js`).
- `pnpm run presets-check -- --dry-run --explain --engine openrouter --preset standard` against the current catalog. Expect no change to primary.
- Confirm `presets-model-benchmarks.json` `fetchedAt` for the 12-06 hypothesis.
- Run `pnpm run lint` before finishing.