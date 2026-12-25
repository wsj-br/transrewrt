/**
 * Web server: which config keys stay in global config.json (admin-only) vs per-user SQLite prefs.
 */

const { CONFIG_KEY_BY_ENGINE, CUSTOM_CONFIG_KEYS, mergeKeys } = require("../../shared/llm");
const {
  isSecretConfigKey,
  configuredFlagKey,
  isDerivedConfiguredKey,
  hasSecretValue,
} = require("../../shared/config/secretView.js");

const SERVER_GLOBAL_KEYS = new Set([
  ...Object.values(CONFIG_KEY_BY_ENGINE),
  CUSTOM_CONFIG_KEYS.name,
  CUSTOM_CONFIG_KEYS.url,
  "web_session_timeout",
]);

function isServerGlobalKey(key) {
  return SERVER_GLOBAL_KEYS.has(key);
}

/**
 * Keys that belong in user_preferences JSON (everything else from a merged config+state read).
 * Server-global keys are excluded.
 */
function pickUserPreferenceEntries(obj) {
  if (!obj || typeof obj !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isServerGlobalKey(k)) continue;
    if (isDerivedConfiguredKey(k)) continue;
    if (k === "web_session" || k === "web_session_expires_at") continue;
    out[k] = v;
  }
  return out;
}

/**
 * Raw server-global values from a config object, for writing config.json during restore.
 * Not for responses: use `pickServerGlobalEntries` for anything sent to a client.
 * @param {Record<string, unknown>} globalConfig
 */
function pickServerGlobalValues(globalConfig) {
  const out = {};
  for (const k of SERVER_GLOBAL_KEYS) {
    if (globalConfig[k] !== undefined) out[k] = globalConfig[k];
  }
  return out;
}

/**
 * Server-global entries for GET /api/config.
 * - Provider secrets are never returned as values, for any role. Each appears as `<key>_configured`, true when a
 *   value is set in config.json or the environment.
 * - Other server-global values (for example custom provider name and URL) are returned to admins only.
 * @param {Record<string, unknown>} globalConfig - on-disk config.json contents
 * @param {boolean} includeValues - true for admin
 * @param {NodeJS.ProcessEnv} [env]
 */
function pickServerGlobalEntries(globalConfig, includeValues, env = process.env) {
  const effective = mergeKeys(globalConfig || {}, env);
  const out = {};
  for (const k of SERVER_GLOBAL_KEYS) {
    if (isSecretConfigKey(k)) {
      out[configuredFlagKey(k)] = hasSecretValue(effective[k]);
      continue;
    }
    if (includeValues && globalConfig[k] !== undefined) out[k] = globalConfig[k];
  }
  return out;
}

module.exports = {
  SERVER_GLOBAL_KEYS,
  isServerGlobalKey,
  pickUserPreferenceEntries,
  pickServerGlobalEntries,
  pickServerGlobalValues,
};
