const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  MAX_STREAM_CHARS,
  MAX_MESSAGES,
  OPERATION_TYPES,
  recordedCallLabels,
  validateLlmStreamBody,
} = require("./streamRequest");

function validBody(overrides = {}) {
  return {
    canonicalModelId: " openrouter/m1 ",
    messages: [
      { role: "system", content: "Translate." },
      { role: "user", content: "Hello" },
    ],
    operation: "translate",
    temperature: 0.2,
    keepHistory: true,
    sourceLang: "English",
    targetLang: "Spanish",
    ...overrides,
  };
}

describe("validateLlmStreamBody", () => {
  it("accepts a well-formed body and trims the model id", () => {
    const result = validateLlmStreamBody(validBody());
    assert.equal(result.ok, true);
    assert.equal(result.value.canonicalModelId, "openrouter/m1");
    assert.equal(result.value.operation, "translate");
    assert.equal(result.value.keepHistory, true);
    assert.equal(result.value.temperature, 0.2);
    assert.deepEqual(result.value.meta, {
      sourceLang: "English",
      targetLang: "Spanish",
      rewriteMode: null,
      transformPrompt: null,
    });
  });

  it("defaults temperature and treats keepHistory as true only when it is exactly true", () => {
    const result = validateLlmStreamBody(validBody({ temperature: "hot", keepHistory: "yes" }));
    assert.equal(result.value.temperature, 0.3);
    assert.equal(result.value.keepHistory, false);
  });

  it("drops unknown message fields rather than passing them to the provider", () => {
    const result = validateLlmStreamBody(validBody({ messages: [{ role: "user", content: "hi", extra: "x" }] }));
    assert.deepEqual(result.value.messages, [{ role: "user", content: "hi" }]);
  });

  it("refuses a missing or blank model id", () => {
    assert.equal(validateLlmStreamBody(validBody({ canonicalModelId: "  " })).status, 400);
    assert.equal(validateLlmStreamBody(validBody({ canonicalModelId: undefined })).ok, false);
  });

  it("refuses an unknown operation", () => {
    const result = validateLlmStreamBody(validBody({ operation: "delete-everything" }));
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
  });

  it("refuses too many messages with 413", () => {
    const messages = Array.from({ length: MAX_MESSAGES + 1 }, () => ({ role: "user", content: "x" }));
    const result = validateLlmStreamBody(validBody({ messages }));
    assert.equal(result.status, 413);
  });

  it("refuses a request over the total character limit with 413, before any provider call", () => {
    const big = "x".repeat(MAX_STREAM_CHARS);
    const result = validateLlmStreamBody(validBody({ messages: [{ role: "user", content: big }, { role: "user", content: "y" }] }));
    assert.equal(result.ok, false);
    assert.equal(result.status, 413);
  });

  it("refuses bad roles and non-string content", () => {
    assert.equal(validateLlmStreamBody(validBody({ messages: [{ role: "tool", content: "x" }] })).ok, false);
    assert.equal(validateLlmStreamBody(validBody({ messages: [{ role: "user", content: 42 }] })).ok, false);
    assert.equal(validateLlmStreamBody(validBody({ messages: [null] })).ok, false);
    assert.equal(validateLlmStreamBody(validBody({ messages: [] })).ok, false);
  });

  it("refuses metadata that is not a string or is too long", () => {
    assert.equal(validateLlmStreamBody(validBody({ sourceLang: 12 })).ok, false);
    assert.equal(validateLlmStreamBody(validBody({ transformPrompt: "p".repeat(201) })).ok, false);
  });

  it("accepts every operation the renderer can send", () => {
    for (const operation of OPERATION_TYPES) {
      assert.equal(validateLlmStreamBody(validBody({ operation })).ok, true, operation);
    }
  });

  it("treats a non-object body as missing required fields", () => {
    assert.equal(validateLlmStreamBody(null).ok, false);
    assert.equal(validateLlmStreamBody("text").ok, false);
  });
});

describe("recordedCallLabels", () => {
  it("keeps prompt-config helper calls in the transform group with their fixed labels", () => {
    assert.deepEqual(recordedCallLabels("translate-prompt", {}), {
      type: "transform",
      transformPrompt: "Translate prompt (button)",
    });
    assert.deepEqual(recordedCallLabels("improve-prompt-config", {}), {
      type: "transform",
      transformPrompt: "Improve prompt (button)",
    });
    assert.deepEqual(recordedCallLabels("generate-prompt-config", {}), {
      type: "transform",
      transformPrompt: "Generate prompt (button)",
    });
  });

  it("records other operations under their own name and the caller's transform label", () => {
    assert.deepEqual(recordedCallLabels("transform", { transformPrompt: "Formal" }), {
      type: "transform",
      transformPrompt: "Formal",
    });
    assert.deepEqual(recordedCallLabels("rewrite", {}), { type: "rewrite", transformPrompt: null });
  });
});
