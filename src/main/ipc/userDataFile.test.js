const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const {
  DEBUG_FILE_KINDS,
  LAST_API_RESULT_FILE,
  resolveUnderUserData,
  resolveDebugFilePath,
} = require("./userDataFile");

const USER_DATA = path.join(os.tmpdir(), "transrewrt-user-data");

describe("resolveUnderUserData", () => {
  it("resolves a basename inside userData", () => {
    const resolved = resolveUnderUserData(USER_DATA, LAST_API_RESULT_FILE);
    assert.equal(resolved, path.resolve(USER_DATA, LAST_API_RESULT_FILE));
  });

  it("rejects traversal, nested names, and absolute paths", () => {
    assert.equal(resolveUnderUserData(USER_DATA, "../config.json"), null);
    assert.equal(resolveUnderUserData(USER_DATA, "..\\config.json"), null);
    assert.equal(resolveUnderUserData(USER_DATA, "subdir/out.json"), null);
    assert.equal(resolveUnderUserData(USER_DATA, "/tmp/out.json"), null);
    assert.equal(resolveUnderUserData(USER_DATA, ""), null);
    assert.equal(resolveUnderUserData(USER_DATA, null), null);
  });
});

describe("resolveDebugFilePath", () => {
  it("maps only the fixed debug kinds onto files under userData", () => {
    for (const [kind, filename] of Object.entries(DEBUG_FILE_KINDS)) {
      assert.equal(resolveDebugFilePath(USER_DATA, kind), path.resolve(USER_DATA, filename));
    }
    assert.equal(resolveDebugFilePath(USER_DATA, "models_api_raw.json"), null);
    assert.equal(resolveDebugFilePath(USER_DATA, "../secrets.json"), null);
    assert.equal(resolveDebugFilePath(USER_DATA, "other"), null);
  });
});
