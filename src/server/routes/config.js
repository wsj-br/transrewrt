/**
 * Routes:
 * - GET /api/config: merged settings for the signed-in user. Provider secrets appear only as `<key>_configured`.
 * - POST /api/config: save a settings snapshot. Admin-only for server-global keys. A blank or absent secret keeps the
 *   stored value, so a snapshot cannot wipe a key by accident.
 * - PUT /api/config/secrets/:key and DELETE /api/config/secrets/:key: admin-only write and explicit clear of one secret.
 * - GET /api/config/default: bundled defaults.
 */

const fs = require("fs");
const express = require("express");
const {
  isServerGlobalKey,
  pickServerGlobalEntries,
} = require("../utils/webConfigKeys.js");
const { requireAdmin } = require("../utils/authMiddleware.js");
const {
  applyHistoryEnvToClientConfig,
  isHistoryDisabledByEnv,
} = require("../../shared/historyEnv.js");
const {
  isSecretConfigKey,
  isDerivedConfiguredKey,
  hasSecretValue,
  configuredFlagKey,
} = require("../../shared/config/secretView.js");

/** Stable error code returned when server-global settings cannot be persisted. */
const CONFIG_PERSIST_FAILED = "CONFIG_PERSIST_FAILED";

module.exports = function createConfigRouter(configFile, defaultConfigPath, appDb) {
  const router = express.Router();
  const { readConfig, writeConfig } = configFile;

  function withoutSecretKeys(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (!isSecretConfigKey(k)) out[k] = v;
    }
    return out;
  }

  function loadDefaultConfigJson() {
    try {
      if (defaultConfigPath && fs.existsSync(defaultConfigPath)) {
        return JSON.parse(fs.readFileSync(defaultConfigPath, "utf8"));
      }
    } catch {
      /* ignore */
    }
    return {};
  }

  router.get("/", (req, res) => {

    try {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      const auth = req.authSession;
      if (!auth?.userId) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const fileDefaults = loadDefaultConfigJson();
      const globalRead = readConfig();
      const userPrefs = appDb.getUserPreferencesData(auth.userId) || {};
      const isAdmin = auth.role === "admin";

      // Secret values come only from config.json or the environment, never from defaults or user preferences,
      // so a stale copy in those sources cannot leak or override the `_configured` flags.
      const base = withoutSecretKeys({
        ...fileDefaults,
        ...configFile.DEFAULT_STATE,
        ...userPrefs,
      });
      const merged = {
        ...base,
        ...pickServerGlobalEntries(globalRead, isAdmin),
      };
      merged.web_session = "";
      res.json(applyHistoryEnvToClientConfig(merged));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post("/", (req, res) => {
    try {
      const auth = req.authSession;
      if (!auth?.userId) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const body = req.body;
      if (typeof body !== "object" || body === null) {
        return res.status(400).json({ error: "Invalid config" });
      }

      const serverPart = {};
      const userPart = {};
      let badSecret = false;
      Object.keys(body).forEach((k) => {
        if (k === "web_session" || k === "web_session_expires_at") return;
        if (k === "history_disabled_by_administrator") return;
        if (isDerivedConfiguredKey(k)) return;
        if (isSecretConfigKey(k)) {
          // A blank or absent secret keeps the stored value: snapshots cannot clear keys. Clearing goes through DELETE.
          const value = body[k];
          if (value == null || !hasSecretValue(value)) return;
          if (typeof value !== "string") {
            badSecret = true;
            return;
          }
          serverPart[k] = value.trim();
          return;
        }
        if (isServerGlobalKey(k)) serverPart[k] = body[k];
        else userPart[k] = body[k];
      });
      if (isHistoryDisabledByEnv()) {
        delete serverPart.keep_execution_history;
        delete userPart.keep_execution_history;
      }
      if (badSecret) {
        return res.status(400).json({ error: "Invalid secret value" });
      }

      if (Object.keys(serverPart).length > 0 && auth.role !== "admin") {
        return res.status(403).json({ error: "Admin access required" });
      }

      // Persist server-global settings first: if that fails, nothing else in this request is applied.
      if (Object.keys(serverPart).length > 0) {
        const config = { ...readConfig(), ...serverPart };
        if (!writeConfig(config)) {
          return res.status(500).json({
            error: "Failed to save server settings",
            code: CONFIG_PERSIST_FAILED,
          });
        }
      }

      if (Object.keys(userPart).length > 0) {
        appDb.mergeUserPreferencesData(auth.userId, userPart);
      }

      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  /** Write one provider secret. The value is never echoed back. */
  router.put("/secrets/:key", requireAdmin, (req, res) => {
    const key = req.params.key;
    if (!isSecretConfigKey(key)) {
      return res.status(404).json({ error: "Unknown secret" });
    }
    const value = req.body?.value;
    if (typeof value !== "string" || !hasSecretValue(value)) {
      return res.status(400).json({ error: "A non-empty value is required. Use DELETE to clear a secret." });
    }
    if (!writeConfig({ ...readConfig(), [key]: value.trim() })) {
      return res.status(500).json({ error: "Failed to save server settings", code: CONFIG_PERSIST_FAILED });
    }
    res.json({ success: true, key, [configuredFlagKey(key)]: true });
  });

  /** Clear one provider secret from config.json. Environment-provided keys still count as configured. */
  router.delete("/secrets/:key", requireAdmin, (req, res) => {
    const key = req.params.key;
    if (!isSecretConfigKey(key)) {
      return res.status(404).json({ error: "Unknown secret" });
    }
    if (!writeConfig({ ...readConfig(), [key]: "" })) {
      return res.status(500).json({ error: "Failed to save server settings", code: CONFIG_PERSIST_FAILED });
    }
    res.json({ success: true, key, [configuredFlagKey(key)]: false });
  });

  router.get("/default", (req, res) => {
    try {
      if (fs.existsSync(defaultConfigPath)) {
        const data = fs.readFileSync(defaultConfigPath, "utf8");
        res.json(JSON.parse(data));
      } else {
        res.status(404).json({ error: "Default config not found" });
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
