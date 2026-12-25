const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { applyAppSchema, sql, buildWhereFromTo } = require("../../shared/db/appSchema.js");
const { renameUsageSnapshot, deleteUserAndDetachUsage } = require("./userLifecycle.js");

function setup() {
  const db = new Database(":memory:");
  applyAppSchema(db);
  const now = Date.now();
  for (const [id, name] of [["id-alice", "alice"], ["id-bob", "bob"]]) {
    db.prepare(
      "INSERT INTO users (id, username, password_hash, role, created_at, last_update) VALUES (?, ?, 'x', 'user', ?, ?)",
    ).run(id, name, now, now);
  }
  const callFor = (userId, username) =>
    db
      .prepare(sql.INSERT_API_CALL)
      .run(new Date().toISOString(), "translate", "m", null, null, null, null, 1, 1, 1, 0.5, 10, username, null, null, null, null, null, null, userId)
      .lastInsertRowid;
  const aliceCall = callFor("id-alice", "alice");
  const bobCall = callFor("id-bob", "bob");
  db.prepare(sql.INSERT_ACTION_CONTENT).run(aliceCall, "alice secret input", "alice secret output");
  db.prepare(sql.INSERT_ACTION_CONTENT).run(bobCall, "bob input", "bob output");
  db.prepare("INSERT INTO sessions (id, user_id, created_at, last_seen_at, expires_at) VALUES ('s1', 'id-alice', ?, ?, ?)").run(now, now, now + 1e9);
  db.prepare("INSERT INTO user_preferences (user_id, data) VALUES ('id-alice', '{}')").run();
  db.prepare("INSERT INTO custom_prompts (name, role, instructions, created_at, updated_at, user_id) VALUES ('p', 'r', '[]', 'x', 'x', 'id-alice')").run();
  db.prepare(
    "INSERT INTO glossary_terms (source_language, target_language, source_text, target_text, created_at, updated_at, user_id) VALUES ('en', 'es', 'a', 'b', 'x', 'x', 'id-alice')",
  ).run();
  return { db, aliceCall, bobCall };
}

function count(db, sqlText, ...params) {
  return db.prepare(sqlText).get(...params).n;
}

test("renaming a user keeps history attached and updates the snapshot", () => {
  const { db, aliceCall } = setup();
  db.prepare("UPDATE users SET username = 'alice2' WHERE id = 'id-alice'").run();
  renameUsageSnapshot(db, "id-alice", "alice2");
  const row = db.prepare("SELECT user_id, username FROM api_calls WHERE id = ?").get(aliceCall);
  assert.deepEqual({ ...row }, { user_id: "id-alice", username: "alice2" });
  db.close();
});

test("deleting a user removes their history text but keeps metrics detached from any identity", () => {
  const { db, aliceCall } = setup();
  const removed = deleteUserAndDetachUsage(db, "id-alice");
  assert.equal(removed, 1);

  assert.equal(count(db, "SELECT COUNT(*) AS n FROM action_content WHERE api_call_id = ?", aliceCall), 0);
  const metrics = db.prepare("SELECT user_id, username, cost FROM api_calls WHERE id = ?").get(aliceCall);
  assert.deepEqual({ ...metrics }, { user_id: null, username: null, cost: 0.5 });

  assert.equal(count(db, "SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'id-alice'"), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM user_preferences WHERE user_id = 'id-alice'"), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM custom_prompts WHERE user_id = 'id-alice'"), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM glossary_terms WHERE user_id = 'id-alice'"), 0);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM users WHERE id = 'id-alice'"), 0);
  db.close();
});

test("deleting one user leaves another user's history and content untouched", () => {
  const { db, bobCall } = setup();
  deleteUserAndDetachUsage(db, "id-alice");
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM action_content WHERE api_call_id = ?", bobCall), 1);
  assert.equal(count(db, "SELECT COUNT(*) AS n FROM api_calls WHERE user_id = 'id-bob'"), 1);
  db.close();
});

test("a new account that reuses a deleted name cannot see the old rows", () => {
  const { db } = setup();
  deleteUserAndDetachUsage(db, "id-alice");
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at, last_update) VALUES ('id-alice-2', 'alice', 'x', 'user', 0, 0)").run();
  const { where, params } = buildWhereFromTo(null, null, { userId: "id-alice-2" });
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM api_calls${where}`, ...params), 0);
  db.close();
});
