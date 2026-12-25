const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { applyAppSchema } = require("../db/appSchema.js");
const {
  CALL_STATUS,
  getTextStats,
  startLlmCall,
  finishLlmCall,
  recoverInterruptedLlmCalls,
} = require("./callRecorder");

function newDb() {
  const db = new Database(":memory:");
  applyAppSchema(db);
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, created_at, last_update) VALUES ('u1', 'alice', 'x', 'user', 1, 1)",
  ).run();
  return db;
}

function callRow(db, requestId) {
  return db.prepare("SELECT * FROM api_calls WHERE request_id = ?").get(requestId);
}

function baseInput(requestId, overrides = {}) {
  return {
    requestId,
    userId: "u1",
    username: "alice",
    operation: "translate",
    model: "openrouter/m1",
    sourceLang: "English",
    targetLang: "Spanish",
    inputText: "Hello there world",
    keepHistory: true,
    ...overrides,
  };
}

const OK_USAGE = { prompt_tokens: 10, completion_tokens: 20, cost: 0.004, cost_known: true };

describe("getTextStats", () => {
  it("counts characters, words, and paragraphs the way the renderer does", () => {
    assert.deepEqual(getTextStats("one two\n\nthree"), { chars: 14, words: 3, paragraphs: 2 });
    assert.deepEqual(getTextStats("   "), { chars: 3, words: 0, paragraphs: 0 });
    assert.deepEqual(getTextStats(undefined), { chars: 0, words: 0, paragraphs: 0 });
  });
});

describe("startLlmCall", () => {
  it("writes a running row with input statistics before any provider call", () => {
    const db = newDb();
    startLlmCall(db, baseInput("r1"));
    const row = callRow(db, "r1");
    assert.equal(row.status, CALL_STATUS.RUNNING);
    assert.equal(row.user_id, "u1");
    assert.equal(row.username, "alice");
    assert.equal(row.type, "translate");
    assert.equal(row.input_words, 3);
    assert.equal(row.input_chars, 17);
    assert.equal(row.cost, null);
    assert.equal(row.cost_known, null);
    db.close();
  });

  it("keeps the input text in history when history is on", () => {
    const db = newDb();
    startLlmCall(db, baseInput("r2"));
    const content = db
      .prepare("SELECT input_text FROM action_content WHERE api_call_id = ?")
      .get(callRow(db, "r2").id);
    assert.equal(content.input_text, "Hello there world");
    db.close();
  });

  it("writes no input text when the user has history disabled", () => {
    const db = newDb();
    startLlmCall(db, baseInput("r3", { keepHistory: false }));
    const content = db.prepare("SELECT COUNT(*) AS n FROM action_content WHERE api_call_id = ?").get(callRow(db, "r3").id);
    assert.equal(content.n, 0);
    assert.equal(callRow(db, "r3").status, CALL_STATUS.RUNNING, "the call itself is still recorded");
    db.close();
  });

  it("writes no input text when history is disabled by the administrator", () => {
    const db = newDb();
    const previous = process.env.HISTORY_DISABLED;
    process.env.HISTORY_DISABLED = "true";
    try {
      startLlmCall(db, baseInput("r4", { keepHistory: true }));
    } finally {
      if (previous === undefined) delete process.env.HISTORY_DISABLED;
      else process.env.HISTORY_DISABLED = previous;
    }
    const content = db.prepare("SELECT COUNT(*) AS n FROM action_content WHERE api_call_id = ?").get(callRow(db, "r4").id);
    assert.equal(content.n, 0);
    db.close();
  });

  it("refuses a call without a request id", () => {
    const db = newDb();
    assert.throws(() => startLlmCall(db, baseInput("")), /requestId is required/);
    db.close();
  });
});

describe("finishLlmCall", () => {
  let db;
  beforeEach(() => {
    db = newDb();
  });
  afterEach(() => {
    db.close();
  });

  it("finalizes a successful call with a known cost and the output text", () => {
    startLlmCall(db, baseInput("ok1"));
    const updated = finishLlmCall(db, "ok1", {
      status: CALL_STATUS.OK,
      usage: OK_USAGE,
      costKnown: true,
      generationId: "gen-abc",
      durationMs: 1200,
      tps: 16.7,
      outputText: "Hola mundo",
    });
    assert.equal(updated, true);
    const row = callRow(db, "ok1");
    assert.equal(row.status, CALL_STATUS.OK);
    assert.equal(row.cost, 0.004);
    assert.equal(row.cost_known, 1);
    assert.equal(row.prompt_tokens, 10);
    assert.equal(row.completion_tokens, 20);
    assert.equal(row.generation_id, "gen-abc");
    assert.equal(row.duration_ms, 1200);
    assert.equal(row.output_words, 2);
    const content = db.prepare("SELECT output_text FROM action_content WHERE api_call_id = ?").get(row.id);
    assert.equal(content.output_text, "Hola mundo");
  });

  it("stores NULL cost, not zero, when the cost is unknown", () => {
    startLlmCall(db, baseInput("unk1"));
    finishLlmCall(db, "unk1", { status: CALL_STATUS.OK, usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 }, costKnown: false });
    const row = callRow(db, "unk1");
    assert.equal(row.status, CALL_STATUS.OK);
    assert.equal(row.cost, null);
    assert.equal(row.cost_known, 0);
  });

  it("records an aborted call with no cost", () => {
    startLlmCall(db, baseInput("ab1"));
    finishLlmCall(db, "ab1", { status: CALL_STATUS.ABORTED, outputText: "partial" });
    const row = callRow(db, "ab1");
    assert.equal(row.status, CALL_STATUS.ABORTED);
    assert.equal(row.cost, null);
    assert.equal(row.cost_known, 0);
    const content = db.prepare("SELECT output_text FROM action_content WHERE api_call_id = ?").get(row.id);
    assert.equal(content.output_text, "partial", "text produced before the abort is kept");
  });

  it("records a provider error with a truncated message", () => {
    startLlmCall(db, baseInput("er1"));
    finishLlmCall(db, "er1", { status: CALL_STATUS.ERROR, errorMessage: "x".repeat(2_000) });
    const row = callRow(db, "er1");
    assert.equal(row.status, CALL_STATUS.ERROR);
    assert.equal(row.error_message.length, 500);
  });

  it("records a deadline as timeout", () => {
    startLlmCall(db, baseInput("to1"));
    finishLlmCall(db, "to1", { status: CALL_STATUS.TIMEOUT, errorMessage: "Provider deadline exceeded (idle)" });
    assert.equal(callRow(db, "to1").status, CALL_STATUS.TIMEOUT);
  });

  it("finalizes a call only once", () => {
    startLlmCall(db, baseInput("once"));
    assert.equal(finishLlmCall(db, "once", { status: CALL_STATUS.OK, usage: OK_USAGE, costKnown: true }), true);
    assert.equal(finishLlmCall(db, "once", { status: CALL_STATUS.ERROR, errorMessage: "late" }), false);
    assert.equal(callRow(db, "once").status, CALL_STATUS.OK);
  });

  it("rejects a final status that is not terminal", () => {
    startLlmCall(db, baseInput("bad"));
    assert.throws(() => finishLlmCall(db, "bad", { status: CALL_STATUS.RUNNING }), /invalid final call status/);
    assert.throws(() => finishLlmCall(db, "bad", { status: "bogus" }), /invalid final call status/);
    assert.equal(callRow(db, "bad").status, CALL_STATUS.RUNNING);
  });

  it("rolls the whole finalization back when one statement fails", () => {
    startLlmCall(db, baseInput("tx1"));
    db.exec("DROP TABLE action_content");
    assert.throws(() => finishLlmCall(db, "tx1", { status: CALL_STATUS.OK, usage: OK_USAGE, costKnown: true, outputText: "x" }));
    const row = callRow(db, "tx1");
    assert.equal(row.status, CALL_STATUS.RUNNING, "the status update was rolled back with the failed output write");
    assert.equal(row.cost, null);
    assert.equal(db.inTransaction, false);
  });
});

describe("recoverInterruptedLlmCalls", () => {
  it("marks calls left running by a restart as interrupted, with unknown cost", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "callrec-"));
    const file = path.join(dir, "app.db");
    try {
      let db = new Database(file);
      applyAppSchema(db);
      db.prepare(
        "INSERT INTO users (id, username, password_hash, role, created_at, last_update) VALUES ('u1', 'alice', 'x', 'user', 1, 1)",
      ).run();
      startLlmCall(db, baseInput("crash1"));
      startLlmCall(db, baseInput("done1"));
      finishLlmCall(db, "done1", { status: CALL_STATUS.OK, usage: OK_USAGE, costKnown: true });
      db.close(); // the process dies here, mid-stream

      db = new Database(file);
      applyAppSchema(db);
      assert.equal(recoverInterruptedLlmCalls(db), 1);
      const crashed = callRow(db, "crash1");
      assert.equal(crashed.status, CALL_STATUS.INTERRUPTED);
      assert.equal(crashed.cost, null);
      assert.equal(callRow(db, "done1").status, CALL_STATUS.OK, "finished calls are untouched");
      assert.equal(finishLlmCall(db, "crash1", { status: CALL_STATUS.OK, usage: OK_USAGE, costKnown: true }), false);
      assert.equal(callRow(db, "crash1").status, CALL_STATUS.INTERRUPTED, "an interrupted call is not overwritten");
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
