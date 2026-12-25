/**
 * Crash-safe file replacement: write a same-directory temp file, fsync it, rename over the
 * target, then fsync the directory (best effort). Readers see either the old or the new
 * content, never a truncated file. Files are created with mode 0600 by default because
 * config and backup files can contain provider credentials.
 *
 * Node-compatible shared module (CommonJS). Used by the server, Electron main, and backup code.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DEFAULT_MODE = 0o600;

function fsyncDirectoryBestEffort(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    /* Directory fsync is not supported on every platform (e.g. Windows); the rename is still atomic. */
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Atomically replace `filePath` with `data`.
 * Throws on any failure. On failure the previous file content is left untouched and the temp file is removed.
 * @param {string} filePath
 * @param {string|Buffer} data
 * @param {{ mode?: number }} [options]
 */
function writeFileAtomicSync(filePath, data, options = {}) {
  const mode = options.mode ?? DEFAULT_MODE;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", mode);
    fs.writeFileSync(fd, data);
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      /* fchmod is a no-op on some platforms */
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
  fsyncDirectoryBestEffort(dir);
}

/**
 * Atomically write a value as pretty-printed JSON (2-space indent, no trailing newline).
 * @param {string} filePath
 * @param {unknown} value
 * @param {{ mode?: number }} [options]
 */
function writeJsonFileAtomicSync(filePath, value, options = {}) {
  writeFileAtomicSync(filePath, JSON.stringify(value, null, 2), options);
}

module.exports = {
  writeFileAtomicSync,
  writeJsonFileAtomicSync,
  DEFAULT_MODE,
};
