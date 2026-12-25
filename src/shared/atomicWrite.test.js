const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { writeFileAtomicSync, writeJsonFileAtomicSync } = require("./atomicWrite.js");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "atomic-write-"));
}

test("atomic writer replaces content and leaves no temp files", () => {
  const dir = tempDir();
  const file = path.join(dir, "config.json");
  writeJsonFileAtomicSync(file, { a: 1 });
  writeJsonFileAtomicSync(file, { a: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { a: 2 });
  assert.deepEqual(
    fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")),
    [],
  );
});

test("atomic writer creates files with mode 0600", { skip: process.platform === "win32" }, () => {
  const dir = tempDir();
  const file = path.join(dir, "secret.json");
  writeFileAtomicSync(file, "{}");
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
});

test("failed write keeps the previous file and removes the temp file", () => {
  const dir = tempDir();
  const file = path.join(dir, "config.json");
  writeFileAtomicSync(file, '{"version":"old"}');
  // A directory at the target path makes the final rename fail, after the temp file is fully written.
  const blocked = path.join(dir, "blocked.json");
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(blocked, "keep.txt"), "x");

  assert.throws(() => writeFileAtomicSync(blocked, '{"version":"new"}'));

  assert.equal(fs.readFileSync(file, "utf8"), '{"version":"old"}');
  assert.equal(fs.statSync(blocked).isDirectory(), true);
  assert.deepEqual(
    fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")),
    [],
  );
});

test("writer creates missing parent directories", () => {
  const dir = tempDir();
  const file = path.join(dir, "nested", "deeper", "state.json");
  writeFileAtomicSync(file, "{}");
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
});
