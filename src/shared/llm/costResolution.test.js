const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { resolveOpenRouterCost, hasStreamCost, lookupGenerationWithRetry } = require("./costResolution");

describe("resolveOpenRouterCost", () => {
  it("is known from a successful generation lookup, even when the stream reported nothing", () => {
    assert.deepEqual(resolveOpenRouterCost({ metaCost: undefined, generationUsage: { cost: 0.002 } }), {
      cost: 0.002,
      costKnown: true,
    });
  });

  it("reads a string cost from the lookup as a number", () => {
    assert.deepEqual(resolveOpenRouterCost({ generationUsage: { cost: "0.01" } }), { cost: 0.01, costKnown: true });
  });

  it("is known from a positive cost on the stream when no lookup was needed", () => {
    assert.deepEqual(resolveOpenRouterCost({ metaCost: 0.5, generationUsage: null }), { cost: 0.5, costKnown: true });
  });

  it("is unknown, not free, when the stream says zero and no lookup succeeded", () => {
    assert.deepEqual(resolveOpenRouterCost({ metaCost: 0, generationUsage: null }), { cost: 0, costKnown: false });
  });

  it("is unknown for non-numeric or non-finite stream costs", () => {
    assert.equal(resolveOpenRouterCost({ metaCost: "0.5" }).costKnown, false);
    assert.equal(resolveOpenRouterCost({ metaCost: Number.NaN }).costKnown, false);
    assert.equal(resolveOpenRouterCost({ metaCost: Infinity }).costKnown, false);
    assert.equal(resolveOpenRouterCost({}).costKnown, false);
  });
});

describe("hasStreamCost", () => {
  it("is true only for a finite positive number", () => {
    assert.equal(hasStreamCost(0.01), true);
    assert.equal(hasStreamCost(0), false);
    assert.equal(hasStreamCost(-1), false);
    assert.equal(hasStreamCost(null), false);
    assert.equal(hasStreamCost("1"), false);
  });
});

describe("lookupGenerationWithRetry", () => {
  const noSleep = async () => {};

  it("returns the first successful lookup and stops retrying", async () => {
    let calls = 0;
    const lookup = async () => {
      calls += 1;
      return calls === 2 ? { cost: 0.1 } : null;
    };
    const usage = await lookupGenerationWithRetry(lookup, "gen-1", { sleep: noSleep });
    assert.deepEqual(usage, { cost: 0.1 });
    assert.equal(calls, 2);
  });

  it("returns null after every attempt misses, sleeping only between attempts", async () => {
    const delays = [];
    let calls = 0;
    const usage = await lookupGenerationWithRetry(
      async () => {
        calls += 1;
        return null;
      },
      "gen-2",
      { attempts: 3, delayMs: 10, sleep: async (ms) => delays.push(ms) },
    );
    assert.equal(usage, null);
    assert.equal(calls, 3);
    assert.deepEqual(delays, [10, 20]);
  });

  it("swallows lookup errors so a finished generation is never failed by its cost lookup", async () => {
    let calls = 0;
    const usage = await lookupGenerationWithRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error("upstream 502");
        return { cost: 0.3 };
      },
      "gen-3",
      { sleep: noSleep },
    );
    assert.deepEqual(usage, { cost: 0.3 });
  });
});
