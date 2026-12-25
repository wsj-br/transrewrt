/**
 * Electron main-process secret encryption for provider API keys.
 * Key material lives in transrewrt.key (userData). The format and failure rules are in ./secretCipher.js.
 *
 * Failure policy: encryptApiKey() and decryptApiKey() throw. Callers must abort the write (encrypt) or keep the
 * stored ciphertext (decrypt); neither may persist plaintext or an empty value in place of a secret.
 */

const fs = require("fs");
const crypto = require("crypto");
const { getKeyFilePath } = require("./configPath");
const { writeFileAtomicSync } = require("../shared/atomicWrite.js");
const cipher = require("./secretCipher");

const KEY_FILE_BYTES = 32;

let cachedKey = null;

/** Forget the cached key. Call after the key file is replaced (for example, by a backup restore). */
function clearEncryptionKeyCache() {
  cachedKey = null;
}

/**
 * @param {{ create: boolean }} options - create=true may generate a new key file; decrypt paths must pass false so a
 *   missing key is reported instead of silently orphaning existing ciphertext.
 * @returns {string} key file text (trimmed)
 */
function readKeyFileText({ create }) {
  const keyPath = getKeyFilePath();
  if (cachedKey && cachedKey.path === keyPath) return cachedKey.text;
  let text;
  if (fs.existsSync(keyPath)) {
    text = fs.readFileSync(keyPath, "utf8").trim();
    if (!text) throw new Error("Encryption key file is empty");
  } else {
    if (!create) throw new Error("Encryption key file is missing");
    text = crypto.randomBytes(KEY_FILE_BYTES).toString("hex");
    writeFileAtomicSync(keyPath, text, { mode: 0o600 });
  }
  cachedKey = { path: keyPath, text };
  return text;
}

function isEncryptedApiKey(value) {
  return cipher.isEncryptedSecret(value);
}

/** True for values written by the legacy AES-CBC format, which are re-encrypted on the next save. */
function isLegacyApiKeyFormat(value) {
  return cipher.isEncryptedSecret(value) && !value.startsWith(cipher.V2_PREFIX);
}

/**
 * Encrypt a plaintext API key for storage.
 * @param {string} plainValue
 * @returns {string} encrypted value, or "" for an empty input
 * @throws {Error} if the key file is unusable; the caller must not write the config
 */
function encryptApiKey(plainValue) {
  if (typeof plainValue !== "string" || !plainValue.trim()) return "";
  return cipher.encryptSecret(plainValue, readKeyFileText({ create: true }));
}

/**
 * Decrypt a stored API key.
 * @param {string} encryptedValue
 * @returns {string} plaintext
 * @throws {Error} if the value cannot be authenticated with the current key
 */
function decryptApiKey(encryptedValue) {
  return cipher.decryptSecret(encryptedValue, readKeyFileText({ create: false }));
}

module.exports = {
  ENC_PREFIX: cipher.V1_PREFIX,
  isEncryptedApiKey,
  isLegacyApiKeyFormat,
  encryptApiKey,
  decryptApiKey,
  clearEncryptionKeyCache,
};
