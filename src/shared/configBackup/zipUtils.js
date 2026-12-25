/**
 * Shared ZIP backup constants and safe parsing (Electron main + web server).
 */

const { PassThrough } = require("stream");
const { ZipArchive } = require("archiver");
const AdmZip = require("adm-zip");
const { BACKUP_FORMAT, configBackupFileStem } = require("./fileStem.js");
const { decryptArchive, isEncryptedBackup, isLegacyZipBackup } = require("./archiveCrypto.js");

const BACKUP_VERSION = 1;

function isSafeZipEntryName(entryName) {
  const n = String(entryName).replace(/\\/g, "/");
  if (!n || n.includes("..")) return false;
  if (n.startsWith("/")) return false;
  return true;
}

/**
 * @param {Buffer} zipBuffer
 * @returns {Map<string, Buffer>}
 */
function zipBufferToMap(zipBuffer) {
  const zip = new AdmZip(zipBuffer);
  /** @type {Map<string, Buffer>} */
  const map = new Map();
  for (const e of zip.getEntries()) {
    if (e.isDirectory) continue;
    const name = e.entryName.replace(/\\/g, "/");
    if (!isSafeZipEntryName(name)) continue;
    if (name === "data/app_meta.json") continue;
    map.set(name, e.getData());
  }
  return map;
}

/**
 * @param {Map<string, Buffer>} map
 * @returns {Promise<Buffer>}
 */
function zipMapToBuffer(map) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const pass = new PassThrough();
    pass.on("data", (chunk) => chunks.push(chunk));
    pass.on("error", reject);
    pass.on("end", () => resolve(Buffer.concat(chunks)));
    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on("error", reject);
    archive.pipe(pass);
    for (const [name, buf] of map.entries()) {
      archive.append(buf, { name });
    }
    archive.finalize().catch(reject);
  });
}

/**
 * Open a backup file: decrypt a passphrase envelope, or accept a legacy unencrypted ZIP.
 * @param {Buffer} buffer
 * @param {string} [passphrase]
 * @returns {Promise<{ map: Map<string, Buffer>, encrypted: boolean, legacy: boolean }>}
 */
async function openBackupArchive(buffer, passphrase) {
  if (isEncryptedBackup(buffer)) {
    const zipBuffer = await decryptArchive(buffer, passphrase);
    return { map: zipBufferToMap(zipBuffer), encrypted: true, legacy: false };
  }
  if (isLegacyZipBackup(buffer)) {
    return { map: zipBufferToMap(buffer), encrypted: false, legacy: true };
  }
  throw new Error("Unrecognised backup file");
}

module.exports = {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  configBackupFileStem,
  isSafeZipEntryName,
  zipBufferToMap,
  zipMapToBuffer,
  openBackupArchive,
};
