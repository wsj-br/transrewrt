/**
 * Client-facing view of provider secrets. Secrets never leave the main or server process: a config
 * object sent to a renderer or browser carries `<key>_configured` booleans in place of the values.
 *
 * Node-compatible shared module (CommonJS). Used by Electron config IPC and the web config route.
 */

const { ENCRYPTED_CONFIG_KEYS } = require("../llm");

const SECRET_CONFIG_KEYS = new Set(ENCRYPTED_CONFIG_KEYS);
const CONFIGURED_SUFFIX = "_configured";

/** @param {string} key */
function isSecretConfigKey(key) {
  return SECRET_CONFIG_KEYS.has(key);
}

/** @param {string} key */
function configuredFlagKey(key) {
  return `${key}${CONFIGURED_SUFFIX}`;
}

/** Derived `*_configured` flags are computed by the server and must never be stored back. */
function isDerivedConfiguredKey(key) {
  return typeof key === "string" && key.endsWith(CONFIGURED_SUFFIX);
}

/** @param {unknown} value */
function hasSecretValue(value) {
  return value != null && String(value).trim() !== "";
}

/**
 * Replace every secret value with its `<key>_configured` flag. Non-secret keys pass through unchanged.
 * @param {Record<string, unknown>} config
 * @returns {Record<string, unknown>}
 */
function redactSecretsForClient(config) {
  const out = {};
  for (const [key, value] of Object.entries(config || {})) {
    if (isSecretConfigKey(key)) {
      out[configuredFlagKey(key)] = hasSecretValue(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

module.exports = {
  SECRET_CONFIG_KEYS,
  isSecretConfigKey,
  configuredFlagKey,
  isDerivedConfiguredKey,
  hasSecretValue,
  redactSecretsForClient,
};
