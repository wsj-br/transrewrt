/**
 * Resolve a basename under the userData directory. Rejects traversal, absolute paths, and nested names.
 */

const path = require("path");

const DEBUG_FILE_KINDS = Object.freeze({
  models_api_raw: "models_api_raw.json",
  models_valid: "models_valid.json",
  models_api_error: "models_api_error.json",
});

const LAST_API_RESULT_FILE = "last_api_result.json";

/**
 * @param {string} userDataDir
 * @param {string} filename basename only
 * @returns {string|null}
 */
function resolveUnderUserData(userDataDir, filename) {
  if (typeof userDataDir !== "string" || !userDataDir) return null;
  if (typeof filename !== "string" || !filename) return null;
  if (filename !== path.basename(filename) || filename !== path.normalize(filename)) return null;
  const root = path.resolve(userDataDir);
  const filePath = path.resolve(root, filename);
  const relative = path.relative(root, filePath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return filePath;
}

function resolveDebugFilePath(userDataDir, kind) {
  const filename = DEBUG_FILE_KINDS[kind];
  if (!filename) return null;
  return resolveUnderUserData(userDataDir, filename);
}

module.exports = {
  DEBUG_FILE_KINDS,
  LAST_API_RESULT_FILE,
  resolveUnderUserData,
  resolveDebugFilePath,
};
