const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { applyAppSchema } = require("./appSchema.js");
const { importCustomPrompts } = require("./customPromptsImport.js");

function freshDb() {
  const db = new Database(":memory:");
  applyAppSchema(db);
  return db;
}

function names(db, userId = null) {
  const rows = userId == null
    ? db.prepare("SELECT name FROM custom_prompts WHERE user_id IS NULL ORDER BY name").all()
    : db.prepare("SELECT name FROM custom_prompts WHERE user_id = ? ORDER BY name").all(userId);
  return rows.map((r) => r.name);
}

test("merge import inserts new prompts and updates existing ones by name", () => {
  const db = freshDb();
  importCustomPrompts(db, { prompts: [{ name: "Tone", role: "old" }] });
  const result = importCustomPrompts(db, { prompts: [{ name: "Tone", role: "new" }, { name: "Other", role: "x" }] });
  assert.equal(result.count, 2);
  assert.deepEqual(names(db), ["Other", "Tone"]);
  assert.equal(db.prepare("SELECT role FROM custom_prompts WHERE name = 'Tone'").get().role, "new");
  db.close();
});

test("merge import does not duplicate rows for the single-user scope (user_id NULL)", () => {
  const db = freshDb();
  importCustomPrompts(db, { prompts: [{ name: "A", role: "1" }] });
  importCustomPrompts(db, { prompts: [{ name: "A", role: "2" }] });
  assert.equal(names(db).length, 1);
  db.close();
});

test("replace import clears only the target scope", () => {
  const db = freshDb();
  importCustomPrompts(db, { userId: "alice", prompts: [{ name: "mine", role: "a" }] });
  importCustomPrompts(db, { userId: "bob", prompts: [{ name: "theirs", role: "b" }] });
  importCustomPrompts(db, { userId: "alice", mode: "replace", prompts: [{ name: "new", role: "a2" }] });
  assert.deepEqual(names(db, "alice"), ["new"]);
  assert.deepEqual(names(db, "bob"), ["theirs"]);
  db.close();
});

test("invalid payload is rejected before any existing prompt is deleted", () => {
  const db = freshDb();
  importCustomPrompts(db, { prompts: [{ name: "keep", role: "k" }] });
  assert.throws(() => importCustomPrompts(db, { mode: "replace", prompts: "not-an-array" }), TypeError);
  assert.throws(() => importCustomPrompts(db, { mode: "bogus", prompts: [] }), TypeError);
  assert.deepEqual(names(db), ["keep"]);
  db.close();
});

test("a write failure mid-import rolls back the replace, keeping the previous prompts", () => {
  const db = freshDb();
  importCustomPrompts(db, { prompts: [{ name: "keep-1", role: "k" }, { name: "keep-2", role: "k" }] });
  const poisoned = [
    { name: "fresh-1", role: "ok" },
    // A non-scalar created_at cannot be bound, so the insert throws after the delete has already run.
    { name: "fresh-2", role: "ok", created_at: { not: "bindable" } },
  ];
  assert.throws(() => importCustomPrompts(db, { mode: "replace", prompts: poisoned }));
  assert.deepEqual(names(db), ["keep-1", "keep-2"], "delete is rolled back with the failed insert");
  assert.equal(db.inTransaction, false);
  db.close();
});

test("rows without a name are skipped and counted", () => {
  const db = freshDb();
  const result = importCustomPrompts(db, { prompts: [{ role: "no name" }, null, { name: "ok", role: "r" }] });
  assert.deepEqual(result, { count: 1, skipped: 2 });
  db.close();
});

test("instructions arrays are stored as JSON and prompt_instructions is trimmed", () => {
  const db = freshDb();
  importCustomPrompts(db, {
    prompts: [{ name: "structured", role: "r", instructions: ["a", "b"], prompt_instructions: "  hi  " }],
  });
  const row = db.prepare("SELECT instructions, prompt_instructions FROM custom_prompts WHERE name = 'structured'").get();
  assert.equal(row.instructions, JSON.stringify(["a", "b"]));
  assert.equal(row.prompt_instructions, "hi");
  db.close();
});
