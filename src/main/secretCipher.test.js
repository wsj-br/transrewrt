const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const cipher = require("./secretCipher.js");

const HEX_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const OTHER_HEX_KEY = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
const PLAIN = "sk-or-v1-supersecretvalue";

/** Encrypt with the historical AES-256-CBC format so legacy decrypt is tested against real legacy bytes. */
function legacyEncrypt(plain, keyFileText) {
  const key = cipher.legacyKey(keyFileText);
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv("aes-256-cbc", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return "enc:" + Buffer.concat([iv, ct]).toString("base64");
}

test("v2 round trip returns the original secret and uses the authenticated prefix", () => {
  const stored = cipher.encryptSecret(PLAIN, HEX_KEY);
  assert.ok(stored.startsWith(cipher.V2_PREFIX));
  assert.equal(stored.includes(PLAIN), false, "ciphertext does not contain the plaintext");
  assert.equal(cipher.decryptSecret(stored, HEX_KEY), PLAIN);
});

test("each encryption uses a fresh IV", () => {
  assert.notEqual(cipher.encryptSecret(PLAIN, HEX_KEY), cipher.encryptSecret(PLAIN, HEX_KEY));
});

test("tampering with the ciphertext is detected", () => {
  const stored = cipher.encryptSecret(PLAIN, HEX_KEY);
  const raw = Buffer.from(stored.slice(cipher.V2_PREFIX.length), "base64");
  raw[raw.length - 1] ^= 0x01;
  const tampered = cipher.V2_PREFIX + raw.toString("base64");
  assert.throws(() => cipher.decryptSecret(tampered, HEX_KEY));
});

test("decrypting with the wrong key throws instead of returning an empty string", () => {
  const stored = cipher.encryptSecret(PLAIN, HEX_KEY);
  assert.throws(() => cipher.decryptSecret(stored, OTHER_HEX_KEY));
});

test("truncated v2 input is rejected", () => {
  assert.throws(() => cipher.decryptSecret(cipher.V2_PREFIX + "AAAA", HEX_KEY), /truncated/);
});

test("legacy CBC values still decrypt", () => {
  const legacy = legacyEncrypt(PLAIN, HEX_KEY);
  assert.equal(cipher.decryptSecret(legacy, HEX_KEY), PLAIN);
});

test("plaintext values pass through decryptSecret unchanged", () => {
  assert.equal(cipher.decryptSecret(PLAIN, HEX_KEY), PLAIN);
});

test("encryptSecret leaves already-encrypted values alone so undecryptable ciphertext is preserved", () => {
  const stored = cipher.encryptSecret(PLAIN, HEX_KEY);
  assert.equal(cipher.encryptSecret(stored, HEX_KEY), stored);
  const legacy = legacyEncrypt(PLAIN, HEX_KEY);
  assert.equal(cipher.encryptSecret(legacy, HEX_KEY), legacy);
});

test("empty and whitespace secrets stay empty", () => {
  assert.equal(cipher.encryptSecret("", HEX_KEY), "");
  assert.equal(cipher.encryptSecret("   ", HEX_KEY), "");
});

test("a key file that is too short fails closed rather than falling back", () => {
  assert.throws(() => cipher.encryptSecret(PLAIN, "short"), /too short/);
});

test("non-hex key files are stretched deterministically with HKDF", () => {
  const keyText = "this is a passphrase-style key file of sufficient length";
  const stored = cipher.encryptSecret(PLAIN, keyText);
  assert.equal(cipher.decryptSecret(stored, keyText), PLAIN);
  assert.deepEqual(cipher.deriveV2Key(keyText), cipher.deriveV2Key(keyText));
});

test("encryptConfigSecrets: a failing encryption aborts and never yields plaintext", () => {
  const config = { openrouter_api_key: PLAIN, theme: "dark" };
  assert.throws(
    () =>
      cipher.encryptConfigSecrets(config, ["openrouter_api_key"], () => {
        throw new Error("key unavailable");
      }),
    /key unavailable/,
  );
});

test("encryptConfigSecrets output contains no plaintext secret", () => {
  const config = { openrouter_api_key: PLAIN, theme: "dark", empty_key: "" };
  const out = cipher.encryptConfigSecrets(config, ["openrouter_api_key", "empty_key"], (v) =>
    cipher.encryptSecret(v, HEX_KEY),
  );
  assert.equal(JSON.stringify(out).includes(PLAIN), false);
  assert.equal(out.theme, "dark");
  assert.equal(out.empty_key, "");
  assert.equal(config.openrouter_api_key, PLAIN, "input object is not mutated");
});
