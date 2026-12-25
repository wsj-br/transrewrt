/**
 * Validation for a streamed LLM request, shared by the web route (POST /api/llm/stream) and Electron (llm:stream).
 * Client input is checked before any provider call or call record is written.
 */

/** Operation labels the renderer may send. Each one is a call type shown in the dashboard. */
const OPERATION_TYPES = Object.freeze([
  "translate",
  "translate_alternative",
  "translate_word_alternatives",
  "translate-prompt",
  "improve-prompt-config",
  "generate-prompt-config",
  "rewrite",
  "rewrite_alternative",
  "rewrite_word_alternatives",
  "transform",
]);

/**
 * Prompt-config helper calls have always been shown in the dashboard as `transform` calls with a fixed
 * label. Keep that grouping so existing history and totals do not move.
 */
const RECORDED_AS = Object.freeze({
  "translate-prompt": { type: "transform", transformPrompt: "Translate prompt (button)" },
  "improve-prompt-config": { type: "transform", transformPrompt: "Improve prompt (button)" },
  "generate-prompt-config": { type: "transform", transformPrompt: "Generate prompt (button)" },
});

/**
 * Function name and transform label written to the call record for an operation.
 * @param {string} operation
 * @param {{ transformPrompt?: string|null }} meta
 * @returns {{ type: string, transformPrompt: string|null }}
 */
function recordedCallLabels(operation, meta) {
  const mapped = RECORDED_AS[operation];
  if (mapped) return { type: mapped.type, transformPrompt: mapped.transformPrompt };
  return { type: operation, transformPrompt: meta?.transformPrompt ?? null };
}

const MAX_MODEL_ID_CHARS = 300;
const MAX_MESSAGES = 20;
/** Total characters across all messages (system prompt included). Larger requests are refused before any spend. */
const MAX_STREAM_CHARS = 500_000;
const MAX_META_CHARS = 200;
const ROLES = new Set(["system", "user", "assistant"]);

function optionalMeta(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return undefined;
  if (value.length > MAX_META_CHARS) return undefined;
  return value;
}

/**
 * @param {unknown} body
 * @returns {{ ok: true, value: object } | { ok: false, status: number, error: string }}
 */
function validateLlmStreamBody(body) {
  const b = body && typeof body === "object" ? body : {};
  const fail = (error, status = 400) => ({ ok: false, status, error });

  const canonicalModelId = b.canonicalModelId;
  if (typeof canonicalModelId !== "string" || !canonicalModelId.trim()) {
    return fail("canonicalModelId is required");
  }
  if (canonicalModelId.length > MAX_MODEL_ID_CHARS) return fail("canonicalModelId is too long");

  const messages = b.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return fail("messages array is required");
  }
  if (messages.length > MAX_MESSAGES) return fail("too many messages", 413);

  let totalChars = 0;
  const cleanMessages = [];
  for (const m of messages) {
    if (!m || typeof m !== "object" || !ROLES.has(m.role) || typeof m.content !== "string") {
      return fail("each message needs a valid role and string content");
    }
    totalChars += m.content.length;
    cleanMessages.push({ role: m.role, content: m.content });
  }
  if (totalChars > MAX_STREAM_CHARS) {
    return fail(`request is larger than ${MAX_STREAM_CHARS} characters`, 413);
  }

  const temperature = typeof b.temperature === "number" && Number.isFinite(b.temperature) ? b.temperature : 0.3;

  if (!OPERATION_TYPES.includes(b.operation)) {
    return fail("unknown operation type");
  }

  const meta = {
    sourceLang: optionalMeta(b.sourceLang),
    targetLang: optionalMeta(b.targetLang),
    rewriteMode: optionalMeta(b.rewriteMode),
    transformPrompt: optionalMeta(b.transformPrompt),
  };
  if (Object.values(meta).some((v) => v === undefined)) {
    return fail("call metadata is too long or not a string");
  }

  return {
    ok: true,
    value: {
      canonicalModelId: canonicalModelId.trim(),
      messages: cleanMessages,
      temperature,
      operation: b.operation,
      keepHistory: b.keepHistory === true,
      meta,
    },
  };
}

module.exports = {
  OPERATION_TYPES,
  recordedCallLabels,
  MAX_STREAM_CHARS,
  MAX_MESSAGES,
  validateLlmStreamBody,
};
