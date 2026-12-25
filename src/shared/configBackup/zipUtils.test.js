const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { zipMapToBuffer, zipBufferToMap, openBackupArchive } = require("./zipUtils");
const { encryptArchive } = require("./archiveCrypto");

const FAST = { N: 16, r: 8, p: 1 };

describe("zipMapToBuffer / zipBufferToMap", () => {
  it("round-trips named entries and skips unsafe paths", async () => {
    const map = new Map([
      ["manifest.json", Buffer.from('{"format":"transrewrt-config-backup"}')],
      ["files/config.json", Buffer.from('{"openrouter_api_key":"sk-secret"}')],
    ]);
    const zip = await zipMapToBuffer(map);
    const out = zipBufferToMap(zip);
    assert.equal(out.get("manifest.json").toString(), '{"format":"transrewrt-config-backup"}');
    assert.equal(JSON.parse(out.get("files/config.json").toString()).openrouter_api_key, "sk-secret");
  });
});

describe("openBackupArchive", () => {
  it("decrypts an envelope and returns the inner ZIP map", async () => {
    const map = new Map([["manifest.json", Buffer.from('{"ok":true}')]]);
    const zip = await zipMapToBuffer(map);
    const enc = await encryptArchive(zip, "correct horse", FAST);
    const opened = await openBackupArchive(enc, "correct horse");
    assert.equal(opened.encrypted, true);
    assert.equal(opened.legacy, false);
    assert.equal(opened.map.get("manifest.json").toString(), '{"ok":true}');
  });

  it("opens a legacy unencrypted ZIP with a warning flag", async () => {
    const map = new Map([["manifest.json", Buffer.from('{"legacy":true}')]]);
    const zip = await zipMapToBuffer(map);
    const opened = await openBackupArchive(zip, "");
    assert.equal(opened.legacy, true);
    assert.equal(opened.encrypted, false);
    assert.equal(opened.map.get("manifest.json").toString(), '{"legacy":true}');
  });

  it("rejects an unrecognised file", async () => {
    await assert.rejects(openBackupArchive(Buffer.from("hello"), "correct horse"), /Unrecognised/);
  });
});
