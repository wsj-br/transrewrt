/**
 * Pure secret-at-rest codec for provider API keys (no Electron imports, so it is unit-testable).
 *
 * Formats:
 * - `enc:v2:<base64(iv12 || tag16 || ciphertext)>` — AES-256-GCM (authenticated). Written by all new saves.
 * - `enc:<base64(iv16 || ciphertext)>` — legacy AES-256-CBC (unauthenticated). Decrypt-only; re-encrypted as v2 on next save.
 *
 * Failure policy (fail closed):
 * - encryptSecret() throws instead of returning plaintext, so a config write aborts rather than storing a key in clear.
 * - decryptSecret() throws on a bad tag, wrong key, or truncated input. Callers decide how to recover; they must not
 *   replace the stored ciphertext with an empty value.
 */

const crypto = require("crypto");

const V1_PREFIX = "enc:";
const V2_PREFIX = "enc:v2:";
const KEY_BYTES = 32;
const LEGACY_IV_BYTES = 16;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const HKDF_INFO = "transrewrt:secret-v2";
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;

/** True for any value this codec produced (legacy or v2). Plaintext keys never start with `enc:`. */
function isEncryptedSecret(value) {
  return typeof value === "string" && value.startsWith(V1_PREFIX);
}

/**
 * Key for AES-256-GCM. A 64-hex key file is used directly; any other non-trivial file content is
 * stretched with HKDF-SHA256 so the key is still deterministic for the same file.
 * @param {string} keyFileText - exact contents of transrewrt.key
 * @returns {Buffer} 32-byte key
 */
function deriveV2Key(keyFileText) {
  const raw = String(keyFileText ?? "").trim();
  if (HEX_KEY_RE.test(raw)) return Buffer.from(raw, "hex");
  const bytes = Buffer.from(raw, "utf8");
  if (bytes.length < KEY_BYTES) {
    throw new Error("Encryption key file is invalid (too short)");
  }
  return Buffer.from(crypto.hkdfSync("sha256", bytes, Buffer.alloc(0), HKDF_INFO, KEY_BYTES));
}

/**
 * Key used by the legacy CBC format. Must reproduce the historical derivation exactly so existing values still decrypt.
 * @param {string} keyFileText
 * @returns {Buffer}
 */
function legacyKey(keyFileText) {
  const raw = String(keyFileText ?? "").trim();
  if (HEX_KEY_RE.test(raw)) return Buffer.from(raw, "hex");
  if (raw.length >= KEY_BYTES) return Buffer.from(raw.slice(0, KEY_BYTES), "utf8");
  return Buffer.from(raw, "hex");
}

/**
 * @param {string} plain - plaintext secret (non-empty)
 * @param {Buffer} key - 32-byte key from deriveV2Key
 * @returns {string} `enc:v2:` value
 */
function encryptSecretV2(plain, key) {
  if (typeof plain !== "string") throw new TypeError("Secret must be a string");
  if (key.length !== KEY_BYTES) throw new Error("Encryption key has the wrong length");
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return V2_PREFIX + Buffer.concat([iv, tag, ciphertext]).toString("base64");
}

/**
 * @param {string} value - `enc:v2:` value
 * @param {Buffer} key
 * @returns {string} plaintext
 */
function decryptSecretV2(value, key) {
  const buf = Buffer.from(value.slice(V2_PREFIX.length), "base64");
  if (buf.length < GCM_IV_BYTES + GCM_TAG_BYTES) throw new Error("Encrypted secret is truncated");
  const iv = buf.subarray(0, GCM_IV_BYTES);
  const tag = buf.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES);
  const ciphertext = buf.subarray(GCM_IV_BYTES + GCM_TAG_BYTES);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_TAG_BYTES });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/**
 * Legacy AES-256-CBC decrypt. Throws on any failure.
 * @param {string} value - `enc:` value without a v2 marker
 * @param {Buffer} key
 * @returns {string}
 */
function decryptSecretLegacy(value, key) {
  const buf = Buffer.from(value.slice(V1_PREFIX.length), "base64");
  if (buf.length < LEGACY_IV_BYTES) throw new Error("Legacy encrypted secret is truncated");
  const iv = buf.subarray(0, LEGACY_IV_BYTES);
  const ciphertext = buf.subarray(LEGACY_IV_BYTES);
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/**
 * Encrypt a plaintext secret for storage. Values that are already encrypted are returned unchanged, so a
 * ciphertext that could not be decrypted at load time is preserved rather than destroyed. Empty values stay empty.
 * @param {string} plain
 * @param {string} keyFileText
 * @returns {string}
 * @throws {Error} if the key is unusable. Never returns plaintext.
 */
function encryptSecret(plain, keyFileText) {
  if (typeof plain !== "string" || !plain.trim()) return "";
  if (isEncryptedSecret(plain)) return plain;
  return encryptSecretV2(plain, deriveV2Key(keyFileText));
}

/**
 * Decrypt a stored value. Plaintext (no `enc:` prefix) is returned unchanged.
 * @param {string} stored
 * @param {string} keyFileText
 * @returns {string}
 * @throws {Error} on authentication failure, wrong key, or truncated data
 */
function decryptSecret(stored, keyFileText) {
  if (!isEncryptedSecret(stored)) return stored;
  if (stored.startsWith(V2_PREFIX)) return decryptSecretV2(stored, deriveV2Key(keyFileText));
  return decryptSecretLegacy(stored, legacyKey(keyFileText));
}

/**
 * Return a copy of `config` with each non-empty secret field replaced by `encryptFn(value)`.
 * If any encryption throws, the error propagates and the caller writes nothing. Used by the config saver so
 * plaintext keys cannot reach disk.
 * @param {object} config
 * @param {string[]} secretFields
 * @param {(plain: string) => string} encryptFn
 * @returns {object}
 */
function encryptConfigSecrets(config, secretFields, encryptFn) {
  const out = { ...config };
  for (const field of secretFields) {
    if (typeof out[field] === "string" && out[field].trim() !== "") {
      out[field] = encryptFn(out[field]);
    }
  }
  return out;
}

module.exports = {
  V1_PREFIX,
  V2_PREFIX,
  KEY_BYTES,
  encryptConfigSecrets,
  isEncryptedSecret,
  deriveV2Key,
  legacyKey,
  encryptSecret,
  decryptSecret,
  encryptSecretV2,
  decryptSecretV2,
  decryptSecretLegacy,
};
