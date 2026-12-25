/**
 * Passphrase envelope for configuration backups. The ZIP (which still contains provider keys and
 * password hashes) is encrypted with AES-256-GCM. The key is derived with scrypt so the same
 * file works in the web server and in Electron without a second native module.
 */

const crypto = require("crypto");
const { MIN_PASSPHRASE_LENGTH } = require("./constants");
const { promisify } = require("util");

const scrypt = promisify(crypto.scrypt);

const MAGIC = Buffer.from("TRBKENC1");
const SALT_LEN = 16;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const HEADER_LEN = MAGIC.length + 4 + 4 + 4 + SALT_LEN + NONCE_LEN;
const MAX_SCRYPT_N = 1 << 20;

const DEFAULT_SCRYPT = Object.freeze({
  N: 16384,
  r: 8,
  p: 1,
});

function assertPassphrase(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`);
  }
}

function isEncryptedBackup(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= MAGIC.length && buffer.subarray(0, MAGIC.length).equals(MAGIC);
}

function isLegacyZipBackup(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

async function deriveKey(passphrase, salt, params) {
  return scrypt(passphrase, salt, KEY_LEN, { N: params.N, r: params.r, p: params.p });
}

/**
 * @param {Buffer} zipBuffer
 * @param {string} passphrase
 * @param {{ N?: number, r?: number, p?: number }} [scryptParams]
 * @returns {Promise<Buffer>}
 */
async function encryptArchive(zipBuffer, passphrase, scryptParams = DEFAULT_SCRYPT) {
  assertPassphrase(passphrase);
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0) {
    throw new Error("Backup archive is empty");
  }
  const params = { ...DEFAULT_SCRYPT, ...scryptParams };
  const salt = crypto.randomBytes(SALT_LEN);
  const nonce = crypto.randomBytes(NONCE_LEN);
  const key = await deriveKey(passphrase, salt, params);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(zipBuffer), cipher.final()]);
  const tag = cipher.getAuthTag();
  const header = Buffer.alloc(HEADER_LEN);
  MAGIC.copy(header, 0);
  header.writeUInt32LE(params.N, 8);
  header.writeUInt32LE(params.r, 12);
  header.writeUInt32LE(params.p, 16);
  salt.copy(header, 20);
  nonce.copy(header, 36);
  return Buffer.concat([header, ciphertext, tag]);
}

/**
 * @param {Buffer} encBuffer
 * @param {string} passphrase
 * @returns {Promise<Buffer>} inner ZIP bytes
 */
async function decryptArchive(encBuffer, passphrase) {
  if (!isEncryptedBackup(encBuffer)) {
    throw new Error("Not an encrypted backup");
  }
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new Error("Passphrase required");
  }
  if (encBuffer.length < HEADER_LEN + TAG_LEN) {
    throw new Error("Backup file is truncated");
  }
  const N = encBuffer.readUInt32LE(8);
  const r = encBuffer.readUInt32LE(12);
  const p = encBuffer.readUInt32LE(16);
  if (!Number.isInteger(N) || N < 2 || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0) {
    throw new Error("Backup key-derivation parameters are not allowed");
  }
  if (!Number.isInteger(r) || r < 1 || r > 32) {
    throw new Error("Backup key-derivation parameters are not allowed");
  }
  if (!Number.isInteger(p) || p < 1 || p > 16) {
    throw new Error("Backup key-derivation parameters are not allowed");
  }
  const salt = encBuffer.subarray(20, 36);
  const nonce = encBuffer.subarray(36, HEADER_LEN);
  const tag = encBuffer.subarray(encBuffer.length - TAG_LEN);
  const ciphertext = encBuffer.subarray(HEADER_LEN, encBuffer.length - TAG_LEN);
  const key = await deriveKey(passphrase, salt, { N, r, p });
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("Wrong passphrase or damaged backup");
  }
}

module.exports = {
  MAGIC,
  DEFAULT_SCRYPT,
  MIN_PASSPHRASE_LENGTH,
  isEncryptedBackup,
  isLegacyZipBackup,
  encryptArchive,
  decryptArchive,
};
