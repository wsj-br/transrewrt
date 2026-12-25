/**
 * Regression guard for the renderer secret boundary (H-02): the preload bridge and renderer code must not expose
 * a channel that returns provider secrets, and config IPC must not register one.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const FORBIDDEN = ["getSecretsForRequest", "config:getSecretsForRequest"];

function walk(dir, exts, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out);
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

test("no preload, main, or renderer source references a secrets-returning channel", () => {
  const files = [
    ...walk(path.join(REPO_ROOT, "src", "main"), [".js"]),
    ...walk(path.join(REPO_ROOT, "src", "renderer"), [".ts", ".tsx", ".js"]),
  ].filter((f) => !f.endsWith(path.join("main", "preload.test.js")));
  const hits = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const token of FORBIDDEN) {
      if (text.includes(token)) hits.push(`${path.relative(REPO_ROOT, file)} contains ${token}`);
    }
  }
  assert.deepEqual(hits, []);
});
