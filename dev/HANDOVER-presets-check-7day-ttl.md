# Handover: verify the presets-check 7-day benchmark TTL hypothesis

Paste this whole file into a new session. It is self-contained.

---

You are picking up an investigation in the Transrewrt repo at `/home/wsj/src/transrewrt`. Read `AGENTS.md` first and follow it. Your task is to verify or falsify one hypothesis about why the `presets-check` job swapped the same preset slot between near-equal models. Report the result as VERIFIED, NOT VERIFIED, or INCONCLUSIVE, with evidence.

## Background

The plan is `dev/stop_presets-check_model_flip-flops_65ed07d3.plan.md`. Its root causes and the code changes that address them are already implemented in the working tree but not committed:

- `presets/presets-check/selectReplacement.js`: stickiness in `selectPolicyPair`, unranked-keep, honest `upgrade` and `rebalance` labels.
- `presets/presets-check/check.js`: old and new score or price in change lines and the REPLACE log, plus a per-run `decision_trace` event in `presets-check.log`.
- `presets/presets-check/selectReplacement.test.js`: regression tests (`pnpm test` passes, 113 tests).
- `presets/presets-check/README.md` and `dev/CHANGELOG.md`: docs.

Those changes reduce churn from any cause. This handover is different. It asks what changed the underlying benchmark numbers, and whether the 7-day cache TTL is the cause.

## The hypothesis

The benchmark cache has a 7-day TTL (`BENCHMARK_CACHE_TTL_MS` in `src/shared/modelBenchmarks/benchmarkCache.js`). When an entry is stale, `refreshCache` downloads languagebench, Arena, and models.dev again. If the refreshed numbers move the index or price, the top pick can change.

Evidence so far, from `dev/presets-check_logs.txt` (the production cron log):

- First benchmark load was on 2026-11-29 at about 06:00:04Z. The cache is created then if it did not exist. The log does not print `fetchedAt`, so this is an inference.
- If the cache was created on 2026-11-29 at about 06:00:04Z, it goes stale on 2026-12-06 at about 06:00:04Z.
- The 2026-12-06 06:00:06Z run swapped `openrouter/microsoft/phi-4` to `openrouter/openai/gpt-oss-20b` (score 80.80). The 2026-12-06 06:00:57Z run swapped `google/gemini-2.5-flash-lite` to `google/gemma-4-31b-it` (score 72.70). Those are the same-day swaps the plan calls out.

Counter-evidence, which is why this is only a partial hypothesis:

- The earlier openrouter flips on 2026-11-30, 2026-12-02, and 2026-12-05 do not fall on a TTL boundary. Those need another explanation, most likely daily catalog price or availability changes.
- The 2026-12-12 and 2026-12-21 swaps are also not on a 7-day boundary from 2026-11-29 (they are 13 and 22 days later).

## Other mechanisms to test alongside the TTL

Read `refreshCache` and `isFresh` before testing this.

1. Per-source expiry. Each source (`languagebench`, `arena`, `modelsDev`) has its own `fetchedAt`. They may expire on different days.
2. Failure retry loop. `fail()` sets `error`, and `isFresh()` returns false whenever `error` is set. A source whose fetch keeps failing is re-fetched on every daily run. Each successful fetch can then change the numbers. If the cache shows a non-null `error`, this is a strong candidate.
3. Stale data on failure. On a failed refresh with `refresh` false, the old aggregates are kept, so the failure does not clear them. Check whether a failed refresh left a mix of old and new sources.

## Where the data lives

- Production runtime root is `/data` (`PRESET_CHECK_RUNTIME=/data` in `Dockerfile.presets-check`). The cache is `/data/presets-model-benchmarks.json` inside the `presets-check` container. The log confirms this path on every run.
- The local checkout also has `presets-model-benchmarks.json` at the repo root. A dry run created it on 2026-12-24 with `fetchedAt` set to that day. It is not production evidence. Do not use it to test the 2026-12-06 event.
- The production host or container is not confirmed in this repo. Before any Docker command, follow the Docker and host rules in `/home/wsj/AGENTS.md`: confirm the hostname (`pi-piro`), the Docker context (`default`), and the endpoint. Find the running `presets-check` container read-only first, for example with `docker ps --filter name=presets-check`.

## What to do

1. Read `refreshCache`, `isFresh`, `fail`, and `ensureBenchmarkCache` in `src/shared/modelBenchmarks/benchmarkCache.js`. Confirm the exact refresh and retry behaviour before drawing conclusions.
2. Get read-only production evidence, with no writes and no restarts. Read the cache file from the running container, or from a copy of the volume if that is easier:
   - `fetchedAt` and `error` for each of `languagebench`, `arena`, and `modelsDev`.
   - Whether `error` is non-null.
   - Use selected fields only. Do not print the full file if it is large.
3. Compare the cache `fetchedAt` values with the swap dates in `dev/presets-check_logs.txt`. Ask: did a refresh happen between the 2026-12-05 and 2026-12-06 runs? Did the 2026-11-30, 2026-12-02, and 2026-12-05 flips coincide with any refresh at all?
4. If you can get two cache snapshots from different days, diff the index inputs (`languagebench.models` ChrF, `arena.models` scores, `modelsDev.pricing`) for the affected models: `openrouter/microsoft/phi-4`, `openrouter/openai/gpt-oss-120b`, `openrouter/openai/gpt-oss-20b`, `google/gemma-4-31b-it`, and `google/gemini-2.5-flash-lite`. Show whether a refresh moved their numbers.
5. Use the `verify-this` skill format for the answer: restate the claim as a falsifiable statement, state the baseline and treatment evidence, and return VERIFIED, NOT VERIFIED, or INCONCLUSIVE.

## Constraints

- Read-only on production. Do not restart, recreate, or edit any container. Do not change the Docker volume, `presets.json`, or any cron job. Ask first if a change is needed.
- Do not run `pnpm run presets-check` without `--dry-run` against production paths. A non-dry run writes and pushes `presets.json`.
- Do not commit or push without approval.
- Do not hand-edit translated locale files or non-English docs (`AGENTS.md`).
- Write any new docs in English only, with no bold formatting around inline code or links. A docs-only change needs no CHANGELOG entry.
- If the hypothesis needs a daily cache snapshot going forward, propose the schedule and get approval first (`AGENTS.md`: new backup or schedule requires approval).

## Deliverable

A short report with:

- The verdict (VERIFIED, NOT VERIFIED, or INCONCLUSIVE) and the single claim it tests.
- The `fetchedAt` and `error` table for each source, with the redacted or minimal evidence you used.
- Which of the three mechanisms explains each swap date, if any.
- A recommendation. If the TTL is confirmed, say whether the stickiness fix is enough or whether the benchmark refresh needs its own guard.
