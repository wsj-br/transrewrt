/**
 * llm:getGenerationUsage: the renderer sends only a generation ID and model ID. The API key is read in the main
 * process and must never appear in the result. Invalid IDs and non-OpenRouter models never reach the network.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { registerLlmIpc } = require("./llmIpc.js");

const SENTINEL = "sk-or-SENTINEL-main-process-only";
const GENERATION_ID = "gen-1718000000-AbCdEfGh";

function fakeIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    get(channel) {
      return handlers.get(channel);
    },
  };
}

function setup(config = { openrouter_api_key: SENTINEL }) {
  const ipcMain = fakeIpcMain();
  registerLlmIpc(ipcMain, () => config, () => "/tmp/unused-cache-dir");
  return ipcMain.get("llm:getGenerationUsage");
}

function stubFetch(t, responder) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    calls.push({ url: String(url), opts });
    return responder(calls.length);
  });
  return calls;
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("returns status and usage for a valid generation, using the main-process key", async (t) => {
  const calls = stubFetch(t, () =>
    jsonResponse(200, {
      data: { total_cost: 0.0012, tokens_prompt: 100, tokens_completion: 40 },
    }),
  );
  const handler = setup();
  const result = await handler({}, { generationId: GENERATION_ID, modelId: "openrouter/openai/gpt-4o" });

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /openrouter\.ai\/api\/v1\/generation\?id=gen-1718000000-AbCdEfGh$/);
  assert.equal(calls[0].opts.headers.Authorization, `Bearer ${SENTINEL}`);
  assert.deepEqual(result, {
    status: 200,
    usage: { cost: 0.0012, prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  });
  assert.equal(JSON.stringify(result).includes(SENTINEL), false);
});

test("passes a 404 back so the renderer can retry", async (t) => {
  stubFetch(t, () => jsonResponse(404, { error: "not found" }));
  const result = await setup()({}, { generationId: GENERATION_ID });
  assert.deepEqual(result, { status: 404, usage: null });
});

test("rejects malformed generation IDs without touching the network", async (t) => {
  const calls = stubFetch(t, () => jsonResponse(200, { data: {} }));
  const handler = setup();
  for (const generationId of [
    undefined,
    "",
    "../../key/info",
    "gen-1?x=y",
    `gen-${"a".repeat(200)}`,
    { id: GENERATION_ID },
  ]) {
    const result = await handler({}, { generationId });
    assert.deepEqual(result, { status: 400, usage: null });
  }
  assert.equal(calls.length, 0);
});

test("refuses non-OpenRouter models without touching the network", async (t) => {
  const calls = stubFetch(t, () => jsonResponse(200, { data: {} }));
  const result = await setup()({}, { generationId: GENERATION_ID, modelId: "openai/gpt-4o" });
  assert.deepEqual(result, { status: 0, usage: null });
  assert.equal(calls.length, 0);
});

test("reports status 0 when no OpenRouter key is configured, without a network call", async (t) => {
  const savedEnv = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  t.after(() => {
    if (savedEnv !== undefined) process.env.OPENROUTER_API_KEY = savedEnv;
  });
  const calls = stubFetch(t, () => jsonResponse(200, { data: {} }));
  const result = await setup({})({}, { generationId: GENERATION_ID });
  assert.deepEqual(result, { status: 0, usage: null });
  assert.equal(calls.length, 0);
});

test("network failures reject so the renderer can retry", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(setup()({}, { generationId: GENERATION_ID }), /fetch failed/);
});
