const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const {
  applyAppSchema,
  buildWhereFromTo,
  buildExecutionHistoryWhere,
  sql,
  MIGRATIONS,
  runMigration,
  ensureSchemaMigrationsTable,
} = require("./appSchema.js");

/** Insert one usage row with the same column order as the app's INSERT_API_CALL. */
function insertCall(db, { username = null, userId = undefined, model = "m", type = "translate", timestamp = "2026-06-01T10:00:00.000Z" } = {}) {
  const args = [timestamp, type, model, "English", "Spanish", null, null, 10, 20, 100, 0.01, 30, username, null, null, null, null, null, null];
  if (userId !== undefined) args.push(userId);
  else args.push(null);
  return db.prepare(sql.INSERT_API_CALL).run(...args).lastInsertRowid;
}

function addUser(db, id, username, role = "user") {
  const now = Date.now();
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, created_at, last_login, last_update, must_change_password) VALUES (?, ?, 'x', ?, ?, NULL, ?, 0)",
  ).run(id, username, role, now, now);
}

test("legacy usage rows are backfilled only when the username matches exactly one account", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  // Bring the database to version 2 (users table exists, api_calls has no user_id yet).
  ensureSchemaMigrationsTable(db);
  for (const m of MIGRATIONS.slice(0, 2)) runMigration(db, m);

  addUser(db, "id-alice", "alice");
  addUser(db, "id-bob", "bob");
  // Legacy rows are written before user_id exists, so use the pre-migration column list.
  const legacyInsert = db.prepare(
    "INSERT INTO api_calls (timestamp, type, model, username) VALUES ('2026-06-01T10:00:00.000Z', 'translate', 'm', ?)",
  );
  const aliceRow = legacyInsert.run("alice").lastInsertRowid;
  const upperRow = legacyInsert.run("ALICE").lastInsertRowid;
  const orphanRow = legacyInsert.run("renamed-away").lastInsertRowid;
  const anonymousRow = legacyInsert.run(null).lastInsertRowid;

  applyAppSchema(db);

  const owner = (id) => db.prepare("SELECT user_id, username FROM api_calls WHERE id = ?").get(id);
  assert.equal(owner(aliceRow).user_id, "id-alice");
  assert.equal(owner(upperRow).user_id, "id-alice", "matching is case-insensitive, as account names are");
  assert.equal(owner(orphanRow).user_id, null, "orphaned legacy rows are quarantined, not reassigned");
  assert.equal(owner(orphanRow).username, "renamed-away", "quarantined rows keep their legacy name");
  assert.equal(owner(anonymousRow).user_id, null);
  db.close();
});

test("a user-scoped filter never matches rows owned by another account", () => {
  const db = new Database(":memory:");
  applyAppSchema(db);
  addUser(db, "id-alice", "alice");
  addUser(db, "id-bob", "bob");
  insertCall(db, { userId: "id-alice", username: "alice" });
  insertCall(db, { userId: "id-bob", username: "bob" });
  insertCall(db, { userId: null, username: null });

  const { where, params } = buildWhereFromTo(null, null, { userId: "id-alice" });
  const rows = db.prepare(`SELECT user_id FROM api_calls${where}`).all(...params);
  assert.deepEqual(rows.map((r) => r.user_id), ["id-alice"]);
  db.close();
});

test("a missing identity fails closed: the scope matches no rows", () => {
  const db = new Database(":memory:");
  applyAppSchema(db);
  addUser(db, "id-alice", "alice");
  insertCall(db, { userId: "id-alice", username: "alice" });
  insertCall(db, { userId: null, username: null });

  const { where, params } = buildWhereFromTo(null, null, { userId: null });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM api_calls${where}`).get(...params).n, 0);
  db.close();
});

test("no scope means no ownership filter (single-user views)", () => {
  const db = new Database(":memory:");
  applyAppSchema(db);
  addUser(db, "id-alice", "alice");
  insertCall(db, { userId: "id-alice" });
  insertCall(db, { userId: null });
  const { where, params } = buildWhereFromTo(null, null, null);
  assert.equal(where, "");
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM api_calls${where}`).get(...params).n, 2);
  db.close();
});

test("the Electron username scope still filters on the username snapshot", () => {
  const { where, params } = buildWhereFromTo(null, null, { username: "carol" });
  assert.equal(where, " WHERE username = ?");
  assert.deepEqual(params, ["carol"]);
});

test("execution history scope is applied to the joined alias", () => {
  const { whereClause, params } = buildExecutionHistoryWhere(null, null, { userId: "id-alice" }, "a");
  assert.match(whereClause, /a\.user_id = \?/);
  assert.deepEqual(params, ["id-alice"]);
});
