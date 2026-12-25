/**
 * POST /api/llm/stream over HTTP, against a real schema and an injected provider.
 * Covers call recording: success, client disconnect, provider error, deadline timeout, refusal before any spend,
 * and history kept or dropped per request.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const Database = require("better-sqlite3");
const { applyAppSchema } = require("../../shared/db/appSchema.js");
const { createStreamDeadline } = require("../../shared/llm/deadlines");
const createApiLlmRouter = require("./apiLlm.js");

const silentLog = { info() {}, warn() {}, error() {} };

function newDb() {
  const db = new Database(":memory:");
  applyAppSchema(db);
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, created_at, last_update) VALUES ('u1', 'alice', 'x', 'user', 1, 1)",
  ).run();
  return db;
}

function buildApp(deps) {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use((req, _res, next) => {
    if (req.get("x-test-user") === "u1") req.authSession = { userId: "u1", username: "alice", role: "user" };
    next();
  });
  app.use(
    "/api",
    createApiLlmRouter(
      () => ({}),
      () => {},
      silentLog,
      "/tmp",
      {
        mergeKeys: () => ({ openrouter_api_key: "k" }),
        resolveEngine: () => {},
        ...deps,
      },
    ),
  );
  return app;
}

async function withServer(deps, fn) {
  const server = buildApp(deps).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function streamBody(overrides = {}) {
  return {
    canonicalModelId: "openrouter/m1",
    messages: [
      { role: "system", content: "Translate." },
      { role: "user", content: "Hello there" },
    ],
    operation: "translate",
    keepHistory: true,
    sourceLang: "English",
    targetLang: "Spanish",
    ...overrides,
  };
}

async function post(base, body) {
  return fetch(`${base}/api/llm/stream`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": "u1" },
    body: JSON.stringify(body),
  });
}

/** Poll until the row leaves `running`, so the assertion sees the finalized state. */
async function waitForFinal(db, requestCount = 1) {
  for (let i = 0; i < 100; i += 1) {
    const rows = db.prepare("SELECT * FROM api_calls WHERE status != 'running'").all();
    if (rows.length >= requestCount) return rows;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return db.prepare("SELECT * FROM api_calls").all();
}

describe("POST /api/llm/stream call recording", () => {
  it("records a successful call with the cost, output, and generation id, and streams the provider lines", async () => {
    const db = newDb();
    const usage = { prompt_tokens: 4, completion_tokens: 2, cost: 0.003, cost_known: true };
    const stream = async (_model, _messages, _opts, hooks) => {
      hooks.onText("Hola");
      hooks.onSseLine('data: {"usage":{"cost":0.003},"generation_id":"gen-1"}');
      return { usage, aborted: false, generationId: "gen-1" };
    };
    await withServer({ getDb: () => db, streamCompletion: stream }, async (base) => {
      const res = await post(base, streamBody());
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /generation_id":"gen-1"/);
    });
    const [row] = await waitForFinal(db);
    assert.equal(row.status, "ok");
    assert.equal(row.user_id, "u1");
    assert.equal(row.cost, 0.003);
    assert.equal(row.cost_known, 1);
    assert.equal(row.generation_id, "gen-1");
    assert.equal(row.prompt_tokens, 4);
    assert.equal(row.completion_tokens, 2);
    assert.equal(row.target_lang, "Spanish");
    const content = db.prepare("SELECT input_text, output_text FROM action_content WHERE api_call_id = ?").get(row.id);
    assert.equal(content.input_text, "Hello there");
    assert.equal(content.output_text, "Hola");
    db.close();
  });

  it("records an unknown cost as unknown, not free", async () => {
    const db = newDb();
    const stream = async () => ({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 }, aborted: false, generationId: null });
    await withServer({ getDb: () => db, streamCompletion: stream }, async (base) => {
      await (await post(base, streamBody())).text();
    });
    const [row] = await waitForFinal(db);
    assert.equal(row.status, "ok");
    assert.equal(row.cost, null);
    assert.equal(row.cost_known, 0);
    db.close();
  });

  it("records a client disconnect as aborted, with unknown cost", async () => {
    const db = newDb();
    let providerSawAbort = null;
    let notifyStarted;
    const started = new Promise((resolve) => {
      notifyStarted = resolve;
    });
    const stream = async (_model, _messages, opts, hooks) => {
      hooks.onText("partial");
      notifyStarted();
      await new Promise((resolve) => opts.signal.addEventListener("abort", resolve, { once: true }));
      providerSawAbort = opts.signal.aborted;
      return { usage: null, aborted: true, generationId: null };
    };
    await withServer({ getDb: () => db, streamCompletion: stream }, async (base) => {
      const controller = new AbortController();
      const res = await fetch(`${base}/api/llm/stream`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-user": "u1" },
        body: JSON.stringify(streamBody()),
        signal: controller.signal,
      });
      assert.equal(res.status, 200);
      await started;
      controller.abort();
      await res.body?.cancel().catch(() => {});
    });
    const [row] = await waitForFinal(db);
    assert.equal(providerSawAbort, true, "the provider call was cancelled when the client left");
    assert.equal(row.status, "aborted");
    assert.equal(row.cost, null);
    assert.equal(row.cost_known, 0);
    const content = db.prepare("SELECT output_text FROM action_content WHERE api_call_id = ?").get(row.id);
    assert.equal(content.output_text, "partial");
    db.close();
  });

  it("records a provider error as error and returns the error to the stream", async () => {
    const db = newDb();
    const stream = async () => {
      throw Object.assign(new Error("upstream 500"), { status: 500 });
    };
    await withServer({ getDb: () => db, streamCompletion: stream }, async (base) => {
      const text = await (await post(base, streamBody())).text();
      assert.match(text, /upstream 500/);
    });
    const [row] = await waitForFinal(db);
    assert.equal(row.status, "error");
    assert.equal(row.error_message, "upstream 500");
    assert.equal(row.cost, null);
    db.close();
  });

  it("records a deadline as timeout", async () => {
    const db = newDb();
    const stream = (_model, _messages, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
      });
    const tightDeadline = (options) => createStreamDeadline({ ...options, headersMs: 30, idleMs: 60_000, overallMs: 60_000 });
    await withServer({ getDb: () => db, streamCompletion: stream, createDeadline: tightDeadline }, async (base) => {
      const text = await (await post(base, streamBody())).text();
      assert.match(text, /deadline exceeded/i);
    });
    const [row] = await waitForFinal(db);
    assert.equal(row.status, "timeout");
    assert.equal(row.cost, null);
    db.close();
  });

  it("refuses the call with 503 and never calls the provider when the database is unavailable", async () => {
    let providerCalled = false;
    const stream = async () => {
      providerCalled = true;
      return { usage: null, aborted: false, generationId: null };
    };
    await withServer({ getDb: () => null, streamCompletion: stream }, async (base) => {
      const res = await post(base, streamBody());
      assert.equal(res.status, 503);
    });
    assert.equal(providerCalled, false);
  });

  it("refuses an invalid body before recording or calling the provider", async () => {
    const db = newDb();
    let providerCalled = false;
    const stream = async () => {
      providerCalled = true;
      return { usage: null, aborted: false, generationId: null };
    };
    await withServer({ getDb: () => db, streamCompletion: stream }, async (base) => {
      const res = await post(base, streamBody({ operation: "not-an-operation" }));
      assert.equal(res.status, 400);
    });
    assert.equal(providerCalled, false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM api_calls").get().n, 0);
    db.close();
  });

  it("keeps the call record but no text when the request turns history off", async () => {
    const db = newDb();
    const stream = async (_model, _messages, _opts, hooks) => {
      hooks.onText("secret output");
      return { usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001, cost_known: true }, aborted: false, generationId: null };
    };
    await withServer({ getDb: () => db, streamCompletion: stream }, async (base) => {
      await (await post(base, streamBody({ keepHistory: false }))).text();
    });
    const [row] = await waitForFinal(db);
    assert.equal(row.status, "ok");
    assert.equal(row.cost, 0.001);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM action_content WHERE api_call_id = ?").get(row.id).n, 0);
    db.close();
  });

  it("records prompt-config helper calls under the transform group", async () => {
    const db = newDb();
    const stream = async () => ({ usage: null, aborted: false, generationId: null });
    await withServer({ getDb: () => db, streamCompletion: stream }, async (base) => {
      await (await post(base, streamBody({ operation: "generate-prompt-config" }))).text();
    });
    const [row] = await waitForFinal(db);
    assert.equal(row.type, "transform");
    assert.equal(row.transform_prompt, "Generate prompt (button)");
    db.close();
  });
});
