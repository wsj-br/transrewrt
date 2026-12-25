/**
 * OpenRouter generation IDs look like `gen-1718000000-AbCdEf...`. Only this shape is forwarded to the provider,
 * so a renderer or HTTP caller cannot use the lookup to reach other OpenRouter endpoints.
 */

const GENERATION_ID_PATTERN = /^gen-[A-Za-z0-9_-]{4,120}$/;

/** @param {unknown} id */
function isValidGenerationId(id) {
  return typeof id === "string" && GENERATION_ID_PATTERN.test(id);
}

module.exports = { GENERATION_ID_PATTERN, isValidGenerationId };
