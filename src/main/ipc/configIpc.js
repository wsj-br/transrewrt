/**
 * IPC handlers for config, state, debug file writes, and build timestamp.
 */

const fs = require("fs");
const { app, BrowserWindow } = require("electron");
const { ENCRYPTED_CONFIG_KEYS, engineConfigured, mergeKeys } = require("../../shared/llm");
const {
  applyHistoryEnvToClientConfig,
  isHistoryDisabledByEnv,
} = require("../../shared/historyEnv");
const { writeFileAtomicSync } = require("../../shared/atomicWrite.js");
const { redactSecretsForClient, hasSecretValue, isSecretConfigKey } = require("../../shared/config/secretView.js");
const {
  LAST_API_RESULT_FILE,
  resolveUnderUserData,
  resolveDebugFilePath,
} = require("./userDataFile");

const MAX_DEBUG_JSON_CHARS = 2 * 1024 * 1024;

function configUnchanged(existing, value) {
  if (existing === value) return true;
  if (
    typeof value === "object" &&
    value !== null &&
    typeof existing === "object" &&
    existing !== null
  ) {
    return JSON.stringify(existing) === JSON.stringify(value);
  }
  return false;
}

/**
 * Register config-related IPC handlers.
 * @param {import("electron").IpcMain} ipcMain
 * @param {object} ctx - Context from main.js
 * @param {() => object} ctx.getConfigCache
 * @param {() => object} ctx.getStateCache
 * @param {(c: object) => void} ctx.setConfigCache
 * @param {(s: object) => void} ctx.setStateCache
 * @param {() => object} ctx.loadConfigFromFile
 * @param {(config: object) => boolean} ctx.saveConfigToFile
 * @param {() => object} ctx.loadStateFromFile
 * @param {(state: object) => boolean} ctx.saveStateToFile
 * @param {(key: string) => boolean} ctx.isStateKey
 * @param {(config: object) => string} ctx.canonicalConfigString
 * @param {() => string|null} ctx.getBuildTimestamp
 */
function registerConfigIpc(ipcMain, ctx) {
  const {
    getConfigCache,
    getStateCache,
    setConfigCache,
    setStateCache,
    saveConfigToFile,
    saveStateToFile,
    isStateKey,
    canonicalConfigString,
    getBuildTimestamp,
  } = ctx;

  const notifySettingsUpdated = () => {
    BrowserWindow.getAllWindows().forEach((win) => {
      if (win && !win.isDestroyed()) win.webContents.send("settings-updated");
    });
  };

  ipcMain.handle("config:get", () => {
    const cache = getConfigCache();
    const state = getStateCache();
    // Secret values stay in the main process: the renderer gets `<key>_configured` flags only.
    const sanitized = redactSecretsForClient(cache);
    sanitized.llm_configured =
      ENCRYPTED_CONFIG_KEYS.some((f) => hasSecretValue(cache[f])) ||
      hasSecretValue(cache.local_llm_base_url) ||
      engineConfigured("custom", mergeKeys(cache));
    return Promise.resolve(
      applyHistoryEnvToClientConfig({ ...sanitized, ...state }),
    );
  });

  ipcMain.handle("config:set", (_, key, value) => {
    if (typeof key !== "string" || !key) return Promise.resolve(false);
    if (isSecretConfigKey(key) && value != null && typeof value !== "string") {
      return Promise.resolve(false);
    }
    if (key === "keep_execution_history" && isHistoryDisabledByEnv()) {
      return Promise.resolve(true);
    }
    const configCache = getConfigCache();
    const stateCache = getStateCache();
    // Persist first, then update the in-memory cache: a failed write must not leave the cache ahead of disk.
    if (isStateKey(key)) {
      if (configUnchanged(stateCache[key], value)) return Promise.resolve(true);
      const next = { ...stateCache, [key]: value };
      const ok = saveStateToFile(next);
      if (ok) {
        setStateCache(next);
        notifySettingsUpdated();
      }
      return Promise.resolve(ok);
    }
    if (configUnchanged(configCache[key], value)) return Promise.resolve(true);
    const next = { ...configCache, [key]: value };
    const ok = saveConfigToFile(next);
    if (ok) {
      setConfigCache(next);
      notifySettingsUpdated();
    }
    return Promise.resolve(ok);
  });

  /** Returns true only if every part that changed was persisted. */
  ipcMain.handle("config:setAll", (_, newConfig) => {
    if (typeof newConfig !== "object" || newConfig === null) return Promise.resolve(false);
    const configPart = {};
    const statePart = {};
    Object.keys(newConfig).forEach((k) => {
      if (ENCRYPTED_CONFIG_KEYS.includes(k)) return;
      if (isStateKey(k)) statePart[k] = newConfig[k];
      else configPart[k] = newConfig[k];
    });
    if (isHistoryDisabledByEnv()) delete configPart.keep_execution_history;
    let allSaved = true;
    let anySaved = false;
    const configCache = getConfigCache();
    const stateCache = getStateCache();
    if (Object.keys(configPart).length > 0) {
      const nextConfig = { ...configCache, ...configPart };
      if (canonicalConfigString(configCache) !== canonicalConfigString(nextConfig)) {
        const saved = saveConfigToFile(nextConfig);
        if (saved) {
          setConfigCache(nextConfig);
          anySaved = true;
        }
        allSaved = allSaved && saved;
      }
    }
    if (Object.keys(statePart).length > 0) {
      const nextState = { ...stateCache, ...statePart };
      if (canonicalConfigString(stateCache) !== canonicalConfigString(nextState)) {
        const saved = saveStateToFile(nextState);
        if (saved) {
          setStateCache(nextState);
          anySaved = true;
        }
        allSaved = allSaved && saved;
      }
    }
    if (anySaved) notifySettingsUpdated();
    // No changes is a successful no-op; otherwise success means every changed part was persisted.
    return Promise.resolve(allSaved);
  });

  ipcMain.handle("write-last-api-result", (_, payload) => {
    try {
      const dir = app.getPath("userData");
      const filePath = resolveUnderUserData(dir, LAST_API_RESULT_FILE);
      if (!filePath) return Promise.resolve(false);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const MAX_RAW_CHUNKS = 20;
      let toWrite = payload;
      if (payload && Array.isArray(payload.raw) && payload.raw.length > MAX_RAW_CHUNKS) {
        toWrite = { ...payload, raw: payload.raw.slice(0, MAX_RAW_CHUNKS) };
      }
      const json = JSON.stringify(toWrite, null, 2);
      writeFileAtomicSync(filePath, json);
      return Promise.resolve(true);
    } catch (err) {
      console.error("Failed to write last_api_result.json", err);
      return Promise.resolve(false);
    }
  });

  ipcMain.handle("write-debug-file", (_, kind, data) => {
    try {
      const dir = app.getPath("userData");
      const filePath = resolveDebugFilePath(dir, kind);
      if (!filePath) return Promise.resolve(false);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const json = JSON.stringify(data, null, 2);
      if (json.length > MAX_DEBUG_JSON_CHARS) return Promise.resolve(false);
      writeFileAtomicSync(filePath, json);
      return Promise.resolve(true);
    } catch (err) {
      console.error(`Failed to write debug file ${kind}:`, err);
      return Promise.resolve(false);
    }
  });

  ipcMain.handle("get-build-timestamp", () =>
    Promise.resolve(getBuildTimestamp()),
  );
}

module.exports = { registerConfigIpc };
