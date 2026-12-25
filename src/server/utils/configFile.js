/**
 * Config and state file read/write with locking.
 * Merges with default config; strips state keys from config.
 */

const fs = require("fs");
const lockfile = require("proper-lockfile");
const { writeFileAtomicSync } = require("../../shared/atomicWrite.js");

const STATE_KEYS = [
  "last_used_model",
  "settings_active_tab",
  "source_language",
  "target_language",
  "app_mode",
  "rewrite_mode",
  "transform_prompt",
  "web_session",
  "web_session_expires_at",
  "web_view",
];

const DEFAULT_STATE = {
  last_used_model: "openrouter/openrouter/free",
  settings_active_tab: "api",
  source_language: "Detect Language",
  target_language: "Spanish",
  app_mode: "translate",
  rewrite_mode: "Check Spelling & Grammar",
  transform_prompt: null,
  web_session: "",
  web_session_expires_at: null,
  web_view: "workspace",
};

function isStateKey(key) {
  return STATE_KEYS.includes(key);
}

function stripStateKeysAndDeprecated(obj) {
  const out = { ...obj };
  STATE_KEYS.forEach((k) => delete out[k]);
  return out;
}

function canonicalStringify(obj) {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj))
    return "[" + obj.map(canonicalStringify).join(",") + "]";
  const keys = Object.keys(obj).sort();
  return (
    "{" +
    keys
      .map((k) => JSON.stringify(k) + ":" + canonicalStringify(obj[k]))
      .join(",") +
    "}"
  );
}

/**
 * Keep a copy of a file that failed to parse before it is overwritten, so corrupt settings are recoverable.
 * Best effort: a failure here must not block the save.
 */
function preserveUnreadableFile(filePath, content) {
  if (!content || !content.trim()) return;
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    fs.writeFileSync(`${filePath}.corrupt-${stamp}`, content, { encoding: "utf8", mode: 0o600 });
  } catch {
    /* ignore */
  }
}

/**
 * Create config file helpers bound to paths and logger.
 * @param {string} configPath
 * @param {string} statePath
 * @param {string} defaultConfigPath
 * @param {object} log - logger with info, error
 */
function createConfigFile(configPath, statePath, defaultConfigPath, log) {
  const noop = () => {};
  const logger = log || { error: noop, info: noop };

  function readConfig() {
    const lockOpts = { realpath: false };
    let release;
    try {
      const dir = require("path").dirname(configPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(configPath)) {
        writeFileAtomicSync(configPath, "{}");
      }
      release = lockfile.lockSync(configPath, lockOpts);
      let userConfig = {};
      const data = fs.readFileSync(configPath, "utf8");
      if (data.trim()) userConfig = JSON.parse(data);
      let defaultConfig = {};
      if (fs.existsSync(defaultConfigPath)) {
        defaultConfig = JSON.parse(fs.readFileSync(defaultConfigPath, "utf8"));
      }
      const merged = { ...defaultConfig, ...userConfig };
      return stripStateKeysAndDeprecated(merged);
    } catch (err) {
      logger.error("[CONFIG] Failed to load config: " + err.message, { stack: err.stack });
      return {};
    } finally {
      if (release) {
        try {
          release();
        } catch (e) {
          logger.error("[CONFIG] Failed to release config lock:", e.message);
        }
      }
    }
  }

  function writeConfig(config) {
    const lockOpts = { realpath: false };
    let release;
    try {
      const dir = require("path").dirname(configPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(configPath)) writeFileAtomicSync(configPath, "{}");
      release = lockfile.lockSync(configPath, lockOpts);
      const newContent = JSON.stringify(config, null, 2);
      let current;
      try {
        current = fs.readFileSync(configPath, "utf8");
      } catch {
        current = "";
      }
      let currentParsed;
      try {
        currentParsed = current ? JSON.parse(current) : {};
      } catch {
        currentParsed = {};
        preserveUnreadableFile(configPath, current);
      }
      if (canonicalStringify(currentParsed) === canonicalStringify(config)) {
        return true;
      }
      writeFileAtomicSync(configPath, newContent);
      logger.info("[CONFIG] Config saved.");
      return true;
    } catch (err) {
      logger.error("[CONFIG] Failed to save config: " + err.message, { stack: err.stack });
      return false;
    } finally {
      if (release) {
        try {
          release();
        } catch (e) {
          logger.error("[CONFIG] Failed to release config lock:", e.message);
        }
      }
    }
  }

  function loadState() {
    const lockOpts = { realpath: false };
    let release;
    try {
      const dir = require("path").dirname(statePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(statePath)) {
        release = lockfile.lockSync(statePath, lockOpts);
        const data = fs.readFileSync(statePath, "utf8");
        const fileState = data.trim() ? JSON.parse(data) : {};
        const state = { ...DEFAULT_STATE, ...fileState };
        state.rewrite_mode = state.rewrite_mode ?? state.rewrite_style;
        return state;
      }
      const state = { ...DEFAULT_STATE };
      if (fs.existsSync(configPath)) {
        try {
          const raw = fs.readFileSync(configPath, "utf8");
          const userConfig = raw.trim() ? JSON.parse(raw) : {};
          STATE_KEYS.forEach((k) => {
            if (userConfig[k] !== undefined) state[k] = userConfig[k];
          });
          state.rewrite_mode = state.rewrite_mode ?? userConfig.rewrite_style;
        } catch { /* ignore */ }
      }
      saveState(state);
      return state;
    } catch (err) {
      logger.error("[STATE] Failed to load state: " + err.message, { stack: err.stack });
      return { ...DEFAULT_STATE };
    } finally {
      if (release) {
        try {
          release();
        } catch (e) {
          logger.error("[STATE] Failed to release state lock:", e.message);
        }
      }
    }
  }

  /** On-disk config.json only (no merge with config_default.json). Missing file → {}. */
  function readConfigFileOnly() {
    const lockOpts = { realpath: false };
    let release;
    try {
      const dir = require("path").dirname(configPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(configPath)) return {};
      release = lockfile.lockSync(configPath, lockOpts);
      const data = fs.readFileSync(configPath, "utf8");
      if (!data.trim()) return {};
      return JSON.parse(data);
    } catch (err) {
      logger.error("[CONFIG] readConfigFileOnly failed: " + err.message, { stack: err.stack });
      return {};
    } finally {
      if (release) {
        try {
          release();
        } catch (e) {
          logger.error("[CONFIG] Failed to release config lock:", e.message);
        }
      }
    }
  }

  /** Write config.json as given (no default merge). */
  function writeConfigFileOnly(obj) {
    const lockOpts = { realpath: false };
    let release;
    try {
      const dir = require("path").dirname(configPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(configPath)) writeFileAtomicSync(configPath, "{}");
      release = lockfile.lockSync(configPath, lockOpts);
      const next = obj && typeof obj === "object" ? obj : {};
      const newContent = JSON.stringify(next, null, 2);
      writeFileAtomicSync(configPath, newContent);
      logger.info("[CONFIG] Config file written (backup restore).");
      return true;
    } catch (err) {
      logger.error("[CONFIG] writeConfigFileOnly failed: " + err.message, { stack: err.stack });
      return false;
    } finally {
      if (release) {
        try {
          release();
        } catch (e) {
          logger.error("[CONFIG] Failed to release config lock:", e.message);
        }
      }
    }
  }

  /** On-disk state.json only (no DEFAULT_STATE fill). Missing file → {}. */
  function readStateFileOnly() {
    const lockOpts = { realpath: false };
    let release;
    try {
      const dir = require("path").dirname(statePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(statePath)) return {};
      release = lockfile.lockSync(statePath, lockOpts);
      const data = fs.readFileSync(statePath, "utf8");
      if (!data.trim()) return {};
      const fileState = JSON.parse(data);
      if (fileState && typeof fileState === "object") {
        fileState.rewrite_mode = fileState.rewrite_mode ?? fileState.rewrite_style;
      }
      return fileState && typeof fileState === "object" ? fileState : {};
    } catch (err) {
      logger.error("[STATE] readStateFileOnly failed: " + err.message, { stack: err.stack });
      return {};
    } finally {
      if (release) {
        try {
          release();
        } catch (e) {
          logger.error("[STATE] Failed to release state lock:", e.message);
        }
      }
    }
  }

  /** Write state.json as given (no DEFAULT_STATE merge). */
  function writeStateFileOnly(obj) {
    const lockOpts = { realpath: false };
    let release;
    try {
      const dir = require("path").dirname(statePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(statePath)) writeFileAtomicSync(statePath, "{}");
      release = lockfile.lockSync(statePath, lockOpts);
      const next = obj && typeof obj === "object" ? obj : {};
      writeFileAtomicSync(statePath, JSON.stringify(next, null, 2));
      return true;
    } catch (err) {
      logger.error("[STATE] writeStateFileOnly failed: " + err.message, { stack: err.stack });
      return false;
    } finally {
      if (release) {
        try {
          release();
        } catch (e) {
          logger.error("[STATE] Failed to release state lock:", e.message);
        }
      }
    }
  }

  function saveState(state) {
    const lockOpts = { realpath: false };
    let release;
    try {
      const dir = require("path").dirname(statePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(statePath)) writeFileAtomicSync(statePath, "{}");
      release = lockfile.lockSync(statePath, lockOpts);
      let current;
      try {
        current = fs.readFileSync(statePath, "utf8");
      } catch {
        current = "";
      }
      let currentParsed;
      try {
        currentParsed = current ? JSON.parse(current) : {};
      } catch {
        currentParsed = {};
      }
      if (canonicalStringify(currentParsed) === canonicalStringify(state)) {
        return true;
      }
      writeFileAtomicSync(statePath, JSON.stringify(state, null, 2));
      return true;
    } catch (err) {
      logger.error("[STATE] Failed to save state: " + err.message, { stack: err.stack });
      return false;
    } finally {
      if (release) {
        try {
          release();
        } catch (e) {
          logger.error("[STATE] Failed to release state lock:", e.message);
        }
      }
    }
  }

  return {
    readConfig,
    writeConfig,
    loadState,
    saveState,
    readConfigFileOnly,
    writeConfigFileOnly,
    readStateFileOnly,
    writeStateFileOnly,
    isStateKey,
    stripStateKeysAndDeprecated,
    canonicalStringify,
    STATE_KEYS,
    DEFAULT_STATE,
  };
}

module.exports = {
  createConfigFile,
  STATE_KEYS,
  DEFAULT_STATE,
  isStateKey,
  stripStateKeysAndDeprecated,
  canonicalStringify,
};
