/**
 * OpenRouter cost resolution. A cost is known only when the provider reported a positive cost on the stream,
 * or when a real generation lookup succeeded. A zero with no successful lookup is not "free": it is unknown.
 */

const GENERATION_LOOKUP_ATTEMPTS = 3;
const GENERATION_LOOKUP_DELAY_MS = 1_000;

/**
 * @param {{ metaCost?: unknown, generationUsage?: { cost?: unknown } | null }} input
 * @returns {{ cost: number, costKnown: boolean }} cost is 0 when unknown; store NULL for unknown cost.
 */
function resolveOpenRouterCost({ metaCost, generationUsage }) {
  if (generationUsage) {
    return { cost: Number(generationUsage.cost) || 0, costKnown: true };
  }
  if (typeof metaCost === "number" && Number.isFinite(metaCost) && metaCost > 0) {
    return { cost: metaCost, costKnown: true };
  }
  return { cost: 0, costKnown: false };
}

/** True when the stream already reported a positive cost, so no generation lookup is needed. */
function hasStreamCost(metaCost) {
  return typeof metaCost === "number" && Number.isFinite(metaCost) && metaCost > 0;
}

/**
 * Bounded retry for the generation lookup. The provider may not index a generation for a moment after the
 * stream ends. A lookup that never succeeds yields null, so the caller records the cost as unknown.
 * Lookup errors are swallowed on purpose: they must not fail a completed generation.
 *
 * @param {(generationId: string) => Promise<object|null>} lookup
 * @param {string} generationId
 * @param {{ attempts?: number, delayMs?: number, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<object|null>}
 */
async function lookupGenerationWithRetry(lookup, generationId, options = {}) {
  const {
    attempts = GENERATION_LOOKUP_ATTEMPTS,
    delayMs = GENERATION_LOOKUP_DELAY_MS,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const usage = await lookup(generationId);
      if (usage) return usage;
    } catch {
      /* treated as not found; the next attempt may succeed */
    }
    if (attempt < attempts) await sleep(delayMs * attempt);
  }
  return null;
}

module.exports = {
  GENERATION_LOOKUP_ATTEMPTS,
  GENERATION_LOOKUP_DELAY_MS,
  resolveOpenRouterCost,
  hasStreamCost,
  lookupGenerationWithRetry,
};
