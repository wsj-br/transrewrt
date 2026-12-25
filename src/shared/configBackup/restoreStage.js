/**
 * Snapshot current files before a restore, and put them back if a later phase fails.
 */

const fs = require("fs");
const path = require("path");
const { writeFileAtomicSync } = require("../atomicWrite.js");

const PREV_DIR_NAME = ".restore-prev";

/**
 * @param {string} rootDir
 * @param {{ src: string, name: string }[]} files
 * @returns {string} snapshot directory
 */
function snapshotFiles(rootDir, files) {
  const destDir = path.join(rootDir, PREV_DIR_NAME);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const { src, name } of files) {
    if (!src || !name || name !== path.basename(name)) continue;
    const dest = path.join(destDir, name);
    if (fs.existsSync(src)) {
      writeFileAtomicSync(dest, fs.readFileSync(src));
    } else if (fs.existsSync(dest)) {
      fs.unlinkSync(dest);
    }
  }
  return destDir;
}

/**
 * @param {string} snapshotDir
 * @param {{ src: string, name: string }[]} files
 */
function restoreFilesFromSnapshot(snapshotDir, files) {
  for (const { src, name } of files) {
    if (!src || !name) continue;
    const bak = path.join(snapshotDir, name);
    if (fs.existsSync(bak)) {
      writeFileAtomicSync(src, fs.readFileSync(bak));
    }
  }
}

module.exports = {
  PREV_DIR_NAME,
  snapshotFiles,
  restoreFilesFromSnapshot,
};
