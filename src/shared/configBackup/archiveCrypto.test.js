const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  MAGIC,
  MIN_PASSPHRASE_LENGTH,
  isEncryptedBackup,
  isLegacyZipBackup,
  encryptArchive,
  decryptArchive,
} = require("./archiveCrypto");

const FAST = { N: 16, r: 8, p: 1 };
const PASS = "correct horse";
const ZIPISH = Buffer.from("PK\x03\x04 inner-zip-bytes");

describe("backup envelope", () => {
  it("round-trips a payload with a valid passphrase", async () => {
    const enc = await encryptArchive(ZIPISH, PASS, FAST);
    assert.equal(isEncryptedBackup(enc), true);
    assert.equal(enc.subarray(0, 8).equals(MAGIC), true);
    const plain = await decryptArchive(enc, PASS);
    assert.deepEqual(plain, ZIPISH);
  });

  it("refuses a short passphrase", async () => {
    await assert.rejects(encryptArchive(ZIPISH, "short", FAST), /at least 12/);
    assert.equal("short".length < MIN_PASSPHRASE_LENGTH, true);
  });

  it("fails closed on the wrong passphrase", async () => {
    const enc = await encryptArchive(ZIPISH, PASS, FAST);
    await assert.rejects(decryptArchive(enc, "incorrect horse"), /Wrong passphrase/);
  });

  it("detects a legacy ZIP and rejects a truncated envelope", () => {
    assert.equal(isLegacyZipBackup(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00])), true);
    assert.equal(isLegacyZipBackup(Buffer.from("TRBKENC1xxxx")), false);
    assert.equal(isEncryptedBackup(Buffer.from("nope")), false);
  });
});
