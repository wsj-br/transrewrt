const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  sameFamily,
  selectSlotReplacement,
  selectReplacementPair,
  selectPolicyPair,
  resolveVerifiedChoice,
} = require("./selectReplacement.js");
const { evaluateCircuitBreaker } = require("./circuitBreaker.js");

function model(id, promptPer1M) {
  const perToken = promptPer1M == null ? null : promptPer1M / 1e6;
  return {
    id,
    pricing:
      perToken == null
        ? undefined
        : { prompt: perToken, completion: perToken },
  };
}

const baseCatalog = [
  model("openai/gpt-4o-mini-2024-07-18", 0.4),
  model("openai/other-strong", 1),
  model("openai/gpt-4o-mini-free:free", 0),
];

describe("selectReplacement", () => {
  it("prefers a same-family successor over a higher-scored shortlist model", () => {
    const picked = selectSlotReplacement({
      engine: "openai",
      unavailableId: "openai/gpt-4o-mini",
      benchmarkOk: true,
      ranked: [
        { model_id: "openai/other-strong", score: 0.95, below_floor: false },
        { model_id: "openai/gpt-4o-mini-2024-07-18", score: 0.4, below_floor: false },
      ],
      shortlist: [
        { model_id: "openai/other-strong", score: 0.95 },
        { model_id: "openai/gpt-4o-mini-2024-07-18", score: 0.4 },
      ],
      catalogModels: baseCatalog,
      priceForId: () => 0.5,
    });
    assert.equal(picked.status, "replacement");
    assert.equal(picked.newId, "openai/gpt-4o-mini-2024-07-18");
    assert.equal(picked.source, "successor");
  });

  it("uses the shortlist when no family successor passes", () => {
    const picked = selectSlotReplacement({
      engine: "openai",
      unavailableId: "openai/retired-model",
      benchmarkOk: true,
      ranked: [{ model_id: "openai/other-strong", score: 0.8, below_floor: false }],
      shortlist: [{ model_id: "openai/other-strong", score: 0.8 }],
      catalogModels: baseCatalog,
    });
    assert.equal(picked.newId, "openai/other-strong");
    assert.equal(picked.source, "shortlist");
  });

  it("falls back to guarded fuzzy when benchmarks are off", () => {
    const picked = selectSlotReplacement({
      engine: "openai",
      unavailableId: "openai/gpt-4o-mini",
      useBenchmark: false,
      benchmarkOk: false,
      catalogModels: baseCatalog,
    });
    assert.equal(picked.source, "fuzzy");
    assert.equal(picked.newId, "openai/gpt-4o-mini-2024-07-18");
  });

  it("does not replace an unavailable id with a batch route", () => {
    const picked = selectSlotReplacement({
      engine: "openrouter",
      unavailableId: "openrouter/openai/gpt-oss-20b-retired",
      benchmarkOk: true,
      ranked: [
        { model_id: "openrouter/openai/gpt-oss-20b:batch", score: 0.99, below_floor: false },
        { model_id: "openrouter/openai/gpt-oss-20b", score: 0.7, below_floor: false },
      ],
      shortlist: [
        { model_id: "openrouter/openai/gpt-oss-20b:batch", score: 0.99 },
        { model_id: "openrouter/openai/gpt-oss-20b", score: 0.7 },
      ],
      catalogModels: [
        model("openrouter/openai/gpt-oss-20b:batch", 0.05),
        model("openrouter/openai/gpt-oss-20b", 0.1),
      ],
    });
    assert.equal(picked.status, "replacement");
    assert.equal(picked.newId, "openrouter/openai/gpt-oss-20b");
  });

  it("keeps free presets on zero-price models", () => {
    const picked = selectSlotReplacement({
      engine: "openai",
      unavailableId: "openai/old:free",
      freeOnly: true,
      benchmarkOk: true,
      ranked: [
        { model_id: "openai/other-strong", score: 0.9, below_floor: false },
        { model_id: "openai/gpt-4o-mini-free:free", score: 0.5, below_floor: false },
      ],
      shortlist: [
        { model_id: "openai/other-strong", score: 0.9 },
        { model_id: "openai/gpt-4o-mini-free:free", score: 0.5 },
      ],
      catalogModels: baseCatalog,
    });
    assert.equal(picked.newId, "openai/gpt-4o-mini-free:free");
  });

  it("rejects a candidate above the price ceiling", () => {
    const picked = selectSlotReplacement({
      engine: "openai",
      unavailableId: "openai/retired-cheap",
      benchmarkOk: true,
      maxPriceRatio: 3,
      priceForId: (id) => (id === "openai/retired-cheap" ? 1 : null),
      ranked: [{ model_id: "openai/other-strong", score: 0.9, below_floor: false }],
      shortlist: [{ model_id: "openai/other-strong", score: 0.9 }],
      catalogModels: [model("openai/other-strong", 10), model("openai/gpt-4o-mini-2024-07-18", 2)],
    });
    assert.notEqual(picked.newId, "openai/other-strong");
  });

  it("does not duplicate primary and fallback", () => {
    const pair = selectReplacementPair({
      engine: "openai",
      primaryId: "openai/dead-a",
      fallbackId: "openai/dead-b",
      primaryUnavailable: true,
      fallbackUnavailable: true,
      benchmarkOk: true,
      ranked: [
        { model_id: "openai/other-strong", score: 0.9, below_floor: false },
        { model_id: "openai/gpt-4o-mini-2024-07-18", score: 0.7, below_floor: false },
      ],
      shortlist: [
        { model_id: "openai/other-strong", score: 0.9 },
        { model_id: "openai/gpt-4o-mini-2024-07-18", score: 0.7 },
      ],
      catalogModels: baseCatalog,
    });
    assert.equal(pair.primary.newId, "openai/other-strong");
    assert.equal(pair.fallback.newId, "openai/gpt-4o-mini-2024-07-18");
    assert.notEqual(pair.primary.newId, pair.fallback.newId);
  });

  it("replaces top-level fields only with a same-family successor", () => {
    const picked = selectSlotReplacement({
      engine: "openrouter",
      unavailableId: "openrouter/~anthropic/claude-sonnet-latest",
      successorOnly: true,
      benchmarkOk: true,
      ranked: [
        { model_id: "openrouter/openai/gpt-4o", score: 0.99, below_floor: false },
        { model_id: "openrouter/anthropic/claude-sonnet-4.6", score: 0.7, below_floor: false },
      ],
      shortlist: [{ model_id: "openrouter/openai/gpt-4o", score: 0.99 }],
      catalogModels: [
        model("openrouter/openai/gpt-4o", 2),
        model("openrouter/anthropic/claude-sonnet-4.6", 3),
      ],
    });
    assert.equal(picked.newId, "openrouter/anthropic/claude-sonnet-4.6");
    assert.equal(picked.source, "successor");
    assert.equal(
      sameFamily(
        "openrouter/~anthropic/claude-sonnet-latest",
        "openrouter/anthropic/claude-sonnet-4.6",
        "openrouter",
        { aliasStem: true },
      ),
      true,
    );
  });

  it("leaves top-level fields unresolved when the only options are outside the family", () => {
    const picked = selectSlotReplacement({
      engine: "openrouter",
      unavailableId: "openrouter/~anthropic/claude-sonnet-latest",
      successorOnly: true,
      useBenchmark: false,
      catalogModels: [model("openrouter/openai/gpt-4o", 2)],
    });
    assert.equal(picked.status, "unresolved");
    assert.equal(picked.newId, null);
  });

  it("walks to the next candidate when the smoke test fails", async () => {
    const exclude = new Set();
    const decision = {
      status: "replacement",
      oldId: "openai/old",
      newId: "openai/a",
      source: "shortlist",
      candidates: [
        { id: "openai/a", source: "shortlist", score: 0.9 },
        { id: "openai/b", source: "shortlist", score: 0.8 },
      ],
    };
    const verified = await resolveVerifiedChoice(decision, exclude, async (id) => id === "openai/b");
    assert.equal(verified.newId, "openai/b");
    assert.equal(verified.verified, true);
    assert.equal(exclude.has("openai/b"), true);
  });

  it("marks the slot unresolved when every smoke test fails", async () => {
    const verified = await resolveVerifiedChoice(
      {
        status: "replacement",
        oldId: "openai/old",
        newId: "openai/a",
        source: "fuzzy",
        candidates: [{ id: "openai/a", source: "fuzzy", score: 0.7 }],
      },
      new Set(),
      async () => false,
    );
    assert.equal(verified.status, "unresolved");
    assert.equal(verified.verifyFailed, true);
  });
});

describe("selectPolicyPair", () => {
  const scored = (id, index, price) => ({
    id,
    index,
    chrf: index,
    arenaScore: index,
    blendedPerMTokens: price,
    belowFloor: false,
    aliasOf: null,
  });

  it("upgrades when a higher ranked model is under the cap", () => {
    const pair = selectPolicyPair({
      primaryId: "openai/old",
      fallbackId: "openai/older",
      primaryUnavailable: false,
      fallbackUnavailable: false,
      suggestion: { maxPrice: 8 },
      ranked: [scored("openai/new", 90, 2), scored("openai/old", 70, 2), scored("openai/older", 60, 2)],
      selected: [scored("openai/new", 90, 2), scored("openai/mid", 80, 2)],
    });
    assert.equal(pair.primary.status, "replacement");
    assert.equal(pair.primary.source, "upgrade");
    assert.equal(pair.primary.newId, "openai/new");
    assert.equal(pair.fallback.newId, "openai/mid");
  });

  it("keeps the current id when it is already first", () => {
    const pair = selectPolicyPair({
      primaryId: "openai/new",
      primaryUnavailable: false,
      suggestion: { maxPrice: 8 },
      ranked: [scored("openai/new", 90, 2)],
      selected: [scored("openai/new", 90, 2)],
    });
    assert.equal(pair.primary.status, "ok");
    assert.equal(pair.primary.newId, null);
  });

  it("replaces an over-cap model and does not replace a scored id with an unscored one", () => {
    const unscored = { id: "openai/blank", index: 40, chrf: null, arenaScore: null, blendedPerMTokens: 1 };
    const current = scored("openai/dear", 80, 20);
    const pair = selectPolicyPair({
      primaryId: "openai/dear",
      primaryUnavailable: false,
      suggestion: { maxPrice: 8 },
      ranked: [current, unscored],
      selected: [unscored],
    });
    assert.equal(pair.primary.status, "unresolved");
    assert.equal(pair.primary.newId, null);
  });

  it("fills an unavailable slot with an unscored model", () => {
    const unscored = { id: "openai/blank", index: 40, chrf: null, arenaScore: null, blendedPerMTokens: 1 };
    const pair = selectPolicyPair({
      primaryId: "openai/gone",
      primaryUnavailable: true,
      suggestion: { maxPrice: 8 },
      ranked: [],
      selected: [unscored],
    });
    assert.equal(pair.primary.newId, "openai/blank");
    assert.equal(pair.primary.source, "unavailable");
  });

  it("keeps a price-profile id across a two-day flip when the cheapest moves by a tiny margin", () => {
    const suggestion = { profile: "price", maxPrice: 8, minDelta: 1 };
    // Day 2: openai/b drops to 0.99, just under openai/a at 1.0. Without stickiness this swaps.
    const pair = selectPolicyPair({
      primaryId: "openai/a",
      primaryUnavailable: false,
      suggestion,
      ranked: [scored("openai/b", 75, 0.99), scored("openai/a", 70, 1.0)],
      selected: [scored("openai/b", 75, 0.99), scored("openai/a", 70, 1.0)],
    });
    assert.equal(pair.primary.status, "ok");
    assert.equal(pair.primary.newId, null);
    assert.equal(pair.primary.reason, "price_within_tolerance");
  });

  it("replaces a price-profile id that is well above the cheapest and labels the price drop", () => {
    const pair = selectPolicyPair({
      primaryId: "openai/a",
      primaryUnavailable: false,
      suggestion: { profile: "price", maxPrice: 8, minDelta: 1 },
      ranked: [scored("openai/b", 75, 0.5), scored("openai/a", 70, 1.0)],
      selected: [scored("openai/b", 75, 0.5), scored("openai/a", 70, 1.0)],
    });
    assert.equal(pair.primary.status, "replacement");
    assert.equal(pair.primary.newId, "openai/b");
    assert.equal(pair.primary.source, "upgrade");
    assert.equal(pair.primary.oldScore, 70);
    assert.equal(pair.primary.oldPrice, 1);
  });

  it("keeps a quality-profile id within min_delta and replaces it when the gap is at least min_delta", () => {
    const suggestion = { profile: "quality", maxPrice: 8, minDelta: 1 };
    const top = scored("openai/top", 90, 2);

    const within = selectPolicyPair({
      primaryId: "openai/cur",
      suggestion,
      ranked: [top, scored("openai/cur", 89.5, 2)],
      selected: [top],
    });
    assert.equal(within.primary.status, "ok");
    assert.equal(within.primary.reason, "quality_within_min_delta");

    const boundary = selectPolicyPair({
      primaryId: "openai/cur",
      suggestion,
      ranked: [top, scored("openai/cur", 89, 2)],
      selected: [top],
    });
    assert.equal(boundary.primary.newId, "openai/top");
    assert.equal(boundary.primary.source, "upgrade");

    const far = selectPolicyPair({
      primaryId: "openai/cur",
      suggestion,
      ranked: [top, scored("openai/cur", 80, 2)],
      selected: [top],
    });
    assert.equal(far.primary.newId, "openai/top");
  });

  it("replaces an over-cap id even when it ranks close to the top", () => {
    const pair = selectPolicyPair({
      primaryId: "openai/dear",
      primaryUnavailable: false,
      suggestion: { profile: "quality", maxPrice: 8, minDelta: 1 },
      ranked: [scored("openai/top", 90, 2), scored("openai/dear", 89.8, 20)],
      selected: [scored("openai/top", 90, 2)],
    });
    assert.equal(pair.primary.newId, "openai/top");
    assert.equal(pair.primary.source, "over_cap");
  });

  it("replaces an unavailable id even when it is still in the ranking", () => {
    const pair = selectPolicyPair({
      primaryId: "openai/gone",
      primaryUnavailable: true,
      suggestion: { profile: "price", maxPrice: 8, minDelta: 1 },
      ranked: [scored("openai/top", 70, 1), scored("openai/gone", 80, 1)],
      selected: [scored("openai/top", 70, 1)],
    });
    assert.equal(pair.primary.newId, "openai/top");
    assert.equal(pair.primary.source, "unavailable");
  });

  it("never keeps a below-floor id, even when its price is the cheapest", () => {
    const low = { ...scored("openai/low", 85, 1), belowFloor: true };
    const pair = selectPolicyPair({
      primaryId: "openai/low",
      primaryUnavailable: false,
      suggestion: { profile: "price", maxPrice: 8, minDelta: 1 },
      ranked: [scored("openai/ok", 70, 1.2), low],
      selected: [scored("openai/ok", 70, 1.2)],
    });
    assert.equal(pair.primary.newId, "openai/ok");
    // Index and price both move the wrong way for this pick, so the label must not say upgrade.
    assert.equal(pair.primary.source, "rebalance");
  });

  it("keeps an available current id that is missing from the ranking", () => {
    const pair = selectPolicyPair({
      primaryId: "openai/free-route:free",
      primaryUnavailable: false,
      suggestion: { profile: "price", maxPrice: 8, minDelta: 1 },
      ranked: [scored("openai/a", 70, 1)],
      selected: [scored("openai/a", 70, 1)],
    });
    assert.equal(pair.primary.status, "ok");
    assert.equal(pair.primary.newId, null);
    assert.equal(pair.primary.reason, "unranked_available");
  });
});

describe("circuit breaker", () => {
  it("trips when a run wants too many replacements", () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ engine: `e${i}` }));
    const verdict = evaluateCircuitBreaker(rows, { maxPerRun: 6, maxPerEngine: 3 });
    assert.equal(verdict.tripped, true);
    assert.equal(verdict.reason, "run");
  });

  it("trips when one provider wants too many replacements", () => {
    const rows = [
      { engine: "google" },
      { engine: "google" },
      { engine: "google" },
      { engine: "google" },
    ];
    const verdict = evaluateCircuitBreaker(rows, { maxPerRun: 6, maxPerEngine: 3 });
    assert.equal(verdict.tripped, true);
    assert.equal(verdict.reason, "engine");
    assert.equal(verdict.engine, "google");
  });
});
