/**
 * Authorization matrix for usage and history routes: user A, user B, and an admin.
 * Runs the real calls router over HTTP against a real schema. Identity is injected by a test-only
 * middleware (x-test-user header) that stands in for requireWebSession.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const Database = require("better-sqlite3");
const { applyAppSchema, sql } = require("../../shared/db/appSchema.js");
const createCallsRouter = require("./calls.js");

const silentLog = { info() {}, warn() {}, error() {} };

function seed() {
  const db = new Database(":memory:");
  applyAppSchema(db);
  const now = Date.now();
  for (const [id, username, role] of [
    ["id-admin", "admin", "admin"],
    ["id-alice", "alice", "user"],
    ["id-bob", "bob", "user"],
  ]) {
    db.prepare(
      "INSERT INTO users (id, username, password_hash, role, created_at, last_update) VALUES (?, ?, 'x', ?, ?, ?)",
    ).run(id, username, role, now, now);
  }
  const addCall = (userId, username, model, ts) => {
    const info = db
      .prepare(sql.INSERT_API_CALL)
      .run(ts, "translate", model, "English", "Spanish", null, null, 1, 1, 1, 0.5, 10, username, null, null, null, null, null, null, userId);
    db.prepare(sql.INSERT_ACTION_CONTENT).run(info.lastInsertRowid, `${username} input`, `${username} output`);
    return info.lastInsertRowid;
  };
  const ids = {
    aliceM1: addCall("id-alice", "alice", "m1", "2026-06-01T10:00:00.000Z"),
    aliceM2: addCall("id-alice", "alice", "m2", "2026-06-02T10:00:00.000Z"),
    bobM1: addCall("id-bob", "bob", "m1", "2026-06-01T11:00:00.000Z"),
    bobM2: addCall("id-bob", "bob", "m2", "2026-06-02T11:00:00.000Z"),
    adminM1: addCall("id-admin", "admin", "m1", "2026-06-03T10:00:00.000Z"),
  };
  return { db, ids };
}

function buildApp(db) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const userId = req.get("x-test-user");
    if (userId) {
      const u = db.prepare("SELECT id, username, role FROM users WHERE id = ?").get(userId);
      if (u) req.authSession = { userId: u.id, username: u.username, role: u.role };
    }
    next();
  });
  app.use("/api", createCallsRouter(() => db, () => {}, silentLog));
  return app;
}

async function withServer(db, fn) {
  const server = buildApp(db).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function call(base, method, path, { user, body } = {}) {
  const headers = {};
  if (user) headers["x-test-user"] = user;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function liveCallIds(db) {
  return db.prepare("SELECT id FROM api_calls ORDER BY id").all().map((r) => r.id);
}

function contentIds(db) {
  return db.prepare("SELECT api_call_id FROM action_content ORDER BY api_call_id").all().map((r) => r.api_call_id);
}

test("unauthenticated destructive requests are refused and delete nothing", async () => {
  const { db } = seed();
  await withServer(db, async (base) => {
    for (const [method, path] of [
      ["DELETE", "/api/calls"],
      ["DELETE", "/api/calls/history"],
      ["POST", "/api/calls/delete-by-model"],
      ["DELETE", "/api/admin/calls"],
    ]) {
      const r = await call(base, method, path, { body: { model: "m1" } });
      assert.equal(r.status, 401, `${method} ${path}`);
    }
  });
  assert.equal(liveCallIds(db).length, 5);
  db.close();
});

test("user A's full usage delete removes only A's rows", async () => {
  const { db, ids } = seed();
  await withServer(db, async (base) => {
    const r = await call(base, "DELETE", "/api/calls", { user: "id-alice" });
    assert.equal(r.status, 200);
  });
  const remaining = liveCallIds(db);
  assert.ok(!remaining.includes(ids.aliceM1) && !remaining.includes(ids.aliceM2));
  assert.ok(remaining.includes(ids.bobM1) && remaining.includes(ids.bobM2) && remaining.includes(ids.adminM1));
  db.close();
});

test("query and body tampering cannot widen a self-service delete to another account", async () => {
  const { db, ids } = seed();
  await withServer(db, async (base) => {
    const r = await call(base, "DELETE", "/api/calls?username=bob&user_id=id-bob", {
      user: "id-alice",
      body: { user_id: "id-bob", username: "bob" },
    });
    assert.equal(r.status, 200);
  });
  const remaining = liveCallIds(db);
  assert.ok(remaining.includes(ids.bobM1) && remaining.includes(ids.bobM2), "bob's rows survive");
  assert.ok(!remaining.includes(ids.aliceM1) && !remaining.includes(ids.aliceM2), "only alice's rows were removed");
  db.close();
});

test("delete-by-model removes only the caller's rows for that model", async () => {
  const { db, ids } = seed();
  await withServer(db, async (base) => {
    const r = await call(base, "POST", "/api/calls/delete-by-model", {
      user: "id-alice",
      body: { model: "m1", user_id: "id-bob" },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.deleted, 1);
  });
  const remaining = liveCallIds(db);
  assert.ok(!remaining.includes(ids.aliceM1));
  assert.ok(remaining.includes(ids.bobM1), "bob's rows for the same model survive");
  assert.ok(remaining.includes(ids.aliceM2), "alice's other models survive");
  db.close();
});

test("self-service history delete removes only the caller's content and keeps usage metrics", async () => {
  const { db, ids } = seed();
  await withServer(db, async (base) => {
    const r = await call(base, "DELETE", "/api/calls/history", { user: "id-alice" });
    assert.equal(r.status, 200);
  });
  const content = contentIds(db);
  assert.ok(!content.includes(ids.aliceM1) && !content.includes(ids.aliceM2), "alice's content is gone");
  assert.ok(content.includes(ids.bobM1) && content.includes(ids.bobM2) && content.includes(ids.adminM1));
  assert.equal(liveCallIds(db).length, 5, "usage metrics are kept");
  db.close();
});

test("non-admins cannot reach the global admin delete routes", async () => {
  const { db } = seed();
  await withServer(db, async (base) => {
    const usage = await call(base, "DELETE", "/api/admin/calls", { user: "id-alice" });
    const history = await call(base, "DELETE", "/api/admin/calls/history", { user: "id-alice" });
    assert.equal(usage.status, 403);
    assert.equal(history.status, 403);
  });
  assert.equal(liveCallIds(db).length, 5);
  assert.equal(contentIds(db).length, 5);
  db.close();
});

test("admin global delete requires the admin route and removes every account's rows", async () => {
  const { db } = seed();
  await withServer(db, async (base) => {
    const r = await call(base, "DELETE", "/api/admin/calls", { user: "id-admin" });
    assert.equal(r.status, 200);
  });
  assert.equal(liveCallIds(db).length, 0);
  db.close();
});

test("admin self-service delete touches only the admin's own rows", async () => {
  const { db, ids } = seed();
  await withServer(db, async (base) => {
    const r = await call(base, "DELETE", "/api/calls", { user: "id-admin" });
    assert.equal(r.status, 200);
  });
  const remaining = liveCallIds(db);
  assert.ok(!remaining.includes(ids.adminM1));
  assert.equal(remaining.length, 4);
  db.close();
});

test("read scope: non-admins ignore ?username=, admins resolve it to an account id", async () => {
  const { db, ids } = seed();
  await withServer(db, async (base) => {
    const aliceView = await call(base, "GET", "/api/calls/all?username=bob", { user: "id-alice" });
    assert.deepEqual(aliceView.body.rows.map((r) => r.id).sort(), [ids.aliceM1, ids.aliceM2].sort());

    const adminView = await call(base, "GET", "/api/calls/all?username=bob", { user: "id-admin" });
    assert.deepEqual(adminView.body.rows.map((r) => r.id).sort(), [ids.bobM1, ids.bobM2].sort());

    const unknown = await call(base, "GET", "/api/calls/all?username=nobody", { user: "id-admin" });
    assert.equal(unknown.body.rows.length, 0, "an unknown name matches no rows");
  });
  db.close();
});

test("history read is always the caller's own rows, even for admins", async () => {
  const { db, ids } = seed();
  await withServer(db, async (base) => {
    const r = await call(base, "GET", "/api/calls/history?username=bob", { user: "id-admin" });
    assert.deepEqual(r.body.rows.map((x) => x.id), [ids.adminM1]);
  });
  db.close();
});

test("clients cannot write call records: POST /api/calls is gone", async () => {
  const { db } = seed();
  await withServer(db, async (base) => {
    const res = await fetch(`${base}/api/calls`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "id-alice" },
      body: JSON.stringify({ type: "translate", model: "m9", username: "bob", user_id: "id-bob" }),
    });
    assert.equal(res.status, 404);
  });
  const row = db.prepare("SELECT id FROM api_calls WHERE model = 'm9'").get();
  assert.equal(row, undefined);
  db.close();
});
