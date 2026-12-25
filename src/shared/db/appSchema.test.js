const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");
const {
  applyAppSchema,
  MIGRATIONS,
  runMigration,
  SCHEMA_MIGRATIONS_TABLE,
} = require("./appSchema.js");

function tempDbPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "schema-test-"));
  return path.join(dir, name);
}

/** Schema as shipped before versioned migrations: rewrite_style, request/response bytes, no FK on action_content. */
function createHistoricalSchema(db) {
  db.exec(`
    CREATE TABLE api_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      type TEXT NOT NULL,
      model TEXT,
      source_lang TEXT,
      target_lang TEXT,
      rewrite_style TEXT,
      transform_prompt TEXT,
      request_bytes INTEGER,
      response_bytes INTEGER,
      duration_ms INTEGER,
      cost REAL,
      tps REAL,
      total_cost REAL,
      username TEXT
    );
    CREATE TABLE action_content (
      api_call_id INTEGER PRIMARY KEY NOT NULL,
      input_text TEXT NOT NULL,
      output_text TEXT NOT NULL
    );
    CREATE TABLE custom_prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      instructions TEXT NOT NULL,
      output_description TEXT DEFAULT 'transformed',
      temperature REAL DEFAULT 0.4,
      target_language INTEGER DEFAULT 0,
      prompt_instructions TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    "INSERT INTO api_calls (timestamp, type, model, rewrite_style, request_bytes, response_bytes, cost, tps, username) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("2026-01-01T10:00:00.000Z", "rewrite", "m1", "Formal", 400, 800, 0.25, 12.5, "alice");
  db.prepare("INSERT INTO action_content (api_call_id, input_text, output_text) VALUES (1, 'in', 'out')").run();
  db.prepare("INSERT INTO action_content (api_call_id, input_text, output_text) VALUES (999, 'orphan', 'orphan')").run();
  db.prepare(
    "INSERT INTO custom_prompts (name, role, instructions, created_at, updated_at) VALUES ('p1', 'r', '[]', 'x', 'x')",
  ).run();
}

test("fresh database is brought to the latest version", () => {
  const db = new Database(":memory:");
  const result = applyAppSchema(db);
  assert.deepEqual(result.applied, MIGRATIONS.map((m) => m.version));
  assert.equal(result.backupPath, null);
  const rows = db.prepare(`SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY version`).all();
  assert.deepEqual(rows.map((r) => r.version), MIGRATIONS.map((m) => m.version));
  db.close();
});

test("applyAppSchema is idempotent", () => {
  const db = new Database(":memory:");
  applyAppSchema(db);
  const second = applyAppSchema(db);
  assert.deepEqual(second.applied, []);
  db.close();
});

test("historical schema migrates without losing rows and enforces the action_content foreign key", () => {
  const dbPath = tempDbPath("legacy.db");
  const legacy = new Database(dbPath);
  legacy.pragma("journal_mode = WAL");
  createHistoricalSchema(legacy);
  legacy.close();

  const db = new Database(dbPath);
  const result = applyAppSchema(db);

  assert.ok(result.backupPath, "a pre-migration backup is written for an existing database");
  assert.ok(fs.existsSync(result.backupPath));
  const backup = new Database(result.backupPath, { readonly: true });
  assert.equal(backup.prepare("SELECT COUNT(*) AS n FROM action_content").get().n, 2, "backup keeps the original rows");
  backup.close();

  const calls = db.prepare("SELECT id, rewrite_mode, prompt_tokens, completion_tokens, username FROM api_calls").all();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].rewrite_mode, "Formal");
  assert.equal(calls[0].prompt_tokens, 100, "request_bytes is converted to tokens");
  assert.equal(calls[0].completion_tokens, 200);

  const content = db.prepare("SELECT api_call_id, input_text FROM action_content").all();
  assert.deepEqual(content, [{ api_call_id: 1, input_text: "in" }], "orphan content row is removed");

  const fks = db.prepare("PRAGMA foreign_key_list(action_content)").all();
  assert.ok(fks.some((fk) => fk.table === "api_calls" && fk.on_delete === "CASCADE"));

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM custom_prompts WHERE user_id IS NULL").get().n, 1);
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1, "foreign keys are enabled after migration");
  db.close();
});

test("a failing migration rolls back its partial changes and records nothing", () => {
  const db = new Database(":memory:");
  applyAppSchema(db);
  const broken = {
    version: 99,
    name: "broken_for_test",
    up(d) {
      d.exec("CREATE TABLE partial_migration_probe (x INTEGER)");
      throw new Error("injected failure");
    },
  };
  assert.throws(() => runMigration(db, broken), /injected failure/);
  const probe = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial_migration_probe'").get();
  assert.equal(probe, undefined, "partial table creation is rolled back");
  const recorded = db.prepare(`SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE version = 99`).get();
  assert.equal(recorded, undefined);
  assert.equal(db.inTransaction, false);
  db.close();
});

test("a migration that leaves foreign key violations is rejected", () => {
  const db = new Database(":memory:");
  applyAppSchema(db);
  const bad = {
    version: 100,
    name: "fk_violation_for_test",
    requiresForeignKeysOff: true,
    up(d) {
      d.exec("CREATE TABLE parent (id INTEGER PRIMARY KEY)");
      d.exec("CREATE TABLE child (pid INTEGER REFERENCES parent(id))");
      d.exec("INSERT INTO child (pid) VALUES (42)");
    },
  };
  assert.throws(() => runMigration(db, bad), /foreign key violation/);
  assert.equal(db.pragma("foreign_keys", { simple: true }), 1, "foreign_keys is restored after failure");
  db.close();
});
