/**
 * Electron: export/import transrewrt-config-backup ZIP (same layout as web server).
 */

const { dialog } = require("electron");
const fs = require("fs");
const path = require("path");
const {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  zipMapToBuffer,
  openBackupArchive,
  configBackupFileStem,
} = require("../shared/configBackup/zipUtils.js");
const { encryptArchive } = require("../shared/configBackup/archiveCrypto.js");
const { MIN_PASSPHRASE_LENGTH, ENCRYPTED_BACKUP_EXTENSION } = require("../shared/configBackup/constants.js");
const { snapshotFiles, restoreFilesFromSnapshot } = require("../shared/configBackup/restoreStage.js");
const { sql, promptTargetLanguageToDb } = require("../shared/db/appSchema.js");
const { getConfigFilePath, getStateFilePath, getKeyFilePath } = require("./configPath");
const { getDbUnavailableMessage } = require("./appDb");
const { writeFileAtomicSync, writeJsonFileAtomicSync } = require("../shared/atomicWrite.js");
const { clearEncryptionKeyCache } = require("./encryption");

function readJsonFileRaw(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return {};
    const o = JSON.parse(raw);
    return o && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
}

function writeJsonFileRaw(filePath, obj) {
  writeJsonFileAtomicSync(filePath, obj && typeof obj === "object" ? obj : {});
}

function parseJsonEntry(map, key, fallback) {
  const buf = map.get(key);
  if (!buf) return fallback;
  try {
    const s = buf.toString("utf8");
    if (!s.trim()) return fallback;
    return JSON.parse(s);
  } catch {
    return fallback;
  }
}

function insertPromptElectron(stmt, row) {
  stmt.run(
    row.name || "",
    row.role || "",
    typeof row.instructions === "string"
      ? row.instructions
      : JSON.stringify(row.instructions || []),
    row.output_description ?? "transformed",
    row.temperature ?? 0.4,
    promptTargetLanguageToDb(row.target_language),
    row.prompt_instructions != null && String(row.prompt_instructions).trim()
      ? String(row.prompt_instructions).trim()
      : null,
    row.created_at || new Date().toISOString(),
    row.updated_at || new Date().toISOString(),
    null,
  );
}

function buildElectronBackupMap(getDb, userDataPath, options = {}) {
  const includeUsageData = !!(options && options.includeUsageData);
  const map = new Map();
  const included = [];
  const configPath = getConfigFilePath();
  const statePath = getStateFilePath();

  const configObj = readJsonFileRaw(configPath);
  map.set("files/config.json", Buffer.from(JSON.stringify(configObj, null, 2), "utf8"));
  included.push("files/config.json");

  const stateObj = readJsonFileRaw(statePath);
  map.set("files/state.json", Buffer.from(JSON.stringify(stateObj, null, 2), "utf8"));
  included.push("files/state.json");

  const keyPath = getKeyFilePath();
  if (fs.existsSync(keyPath)) {
    map.set("files/transrewrt.key", fs.readFileSync(keyPath));
    included.push("files/transrewrt.key");
  }

  const ws = path.join(userDataPath, "window-state.json");
  if (fs.existsSync(ws)) {
    map.set("files/window-state.json", fs.readFileSync(ws));
    included.push("files/window-state.json");
  }
  const sws = path.join(userDataPath, "settings-window-state.json");
  if (fs.existsSync(sws)) {
    map.set("files/settings-window-state.json", fs.readFileSync(sws));
    included.push("files/settings-window-state.json");
  }

  const d = getDb();
  if (!d) throw new Error(getDbUnavailableMessage());
  const prompts = d.prepare(sql.CUSTOM_PROMPTS_GET_ALL).all();
  map.set("data/custom_prompts.json", Buffer.from(JSON.stringify(prompts, null, 2), "utf8"));
  included.push("data/custom_prompts.json");

  if (includeUsageData) {
    const apiCalls = d.prepare("SELECT * FROM api_calls ORDER BY id ASC").all();
    map.set("data/api_calls.json", Buffer.from(JSON.stringify(apiCalls, null, 2), "utf8"));
    included.push("data/api_calls.json");
    const actionContent = d.prepare("SELECT * FROM action_content ORDER BY api_call_id ASC").all();
    map.set("data/action_content.json", Buffer.from(JSON.stringify(actionContent, null, 2), "utf8"));
    included.push("data/action_content.json");
  }

  const manifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    originRuntime: "electron",
    includedFiles: included,
  };
  map.set("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2), "utf8"));
  return map;
}

function restoreUsageDataFromMap(d, map) {
  const apiCallRows = parseJsonEntry(map, "data/api_calls.json", []);
  if (!Array.isArray(apiCallRows) || apiCallRows.length === 0) return;
  const insCall = d.prepare(
    `INSERT OR IGNORE INTO api_calls (id, timestamp, type, model, source_lang, target_lang,
      rewrite_mode, transform_prompt, prompt_tokens, completion_tokens, duration_ms, cost, tps,
      username, input_chars, input_words, input_paragraphs, output_chars, output_words, output_paragraphs)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of apiCallRows) {
    insCall.run(
      r.id,
      r.timestamp,
      r.type,
      r.model,
      r.source_lang,
      r.target_lang,
      r.rewrite_mode,
      r.transform_prompt,
      r.prompt_tokens,
      r.completion_tokens,
      r.duration_ms,
      r.cost,
      r.tps,
      r.username,
      r.input_chars,
      r.input_words,
      r.input_paragraphs,
      r.output_chars,
      r.output_words,
      r.output_paragraphs,
    );
  }
  const contentRows = parseJsonEntry(map, "data/action_content.json", []);
  if (!Array.isArray(contentRows) || contentRows.length === 0) return;
  const insContent = d.prepare(
    "INSERT OR IGNORE INTO action_content (api_call_id, input_text, output_text) VALUES (?, ?, ?)",
  );
  for (const c of contentRows) {
    insContent.run(c.api_call_id, c.input_text, c.output_text);
  }
}

async function applyElectronRestore(getDb, userDataPath, fileBuffer, clearHistory, restoreUsageData, passphrase, failAfter) {
  const opened = await openBackupArchive(fileBuffer, passphrase);
  const map = opened.map;
  const manifest = parseJsonEntry(map, "manifest.json", null);
  if (!manifest || typeof manifest !== "object") {
    throw new Error("Invalid backup: missing manifest.json");
  }
  if (manifest.format !== BACKUP_FORMAT) throw new Error("Invalid backup format");
  if (manifest.version !== BACKUP_VERSION) throw new Error("Unsupported backup version");
  const origin = manifest.originRuntime;
  if (origin !== "web" && origin !== "electron") throw new Error("Invalid originRuntime");
  if (typeof failAfter === "function") failAfter("validate");

  const d = getDb();
  if (!d) throw new Error(getDbUnavailableMessage());

  const configPath = getConfigFilePath();
  const statePath = getStateFilePath();
  const keyPath = getKeyFilePath();
  const filePairs = [
    { src: configPath, name: "config.json" },
    { src: statePath, name: "state.json" },
    { src: keyPath, name: "transrewrt.key" },
    { src: path.join(userDataPath, "window-state.json"), name: "window-state.json" },
    { src: path.join(userDataPath, "settings-window-state.json"), name: "settings-window-state.json" },
  ];
  const snapshotDir = snapshotFiles(userDataPath, filePairs);
  if (typeof failAfter === "function") failAfter("snapshot");

  const writeRestoredFiles = () => {
    const cfg = parseJsonEntry(map, "files/config.json", {});
    const st = parseJsonEntry(map, "files/state.json", {});
    writeJsonFileRaw(configPath, cfg);
    writeJsonFileRaw(statePath, st);
    const keyBuf = map.get("files/transrewrt.key");
    if (keyBuf && Buffer.isBuffer(keyBuf) && keyBuf.length > 0) {
      writeFileAtomicSync(keyPath, keyBuf);
      clearEncryptionKeyCache();
    }
    const wsb = map.get("files/window-state.json");
    if (wsb && Buffer.isBuffer(wsb) && wsb.length > 0) {
      writeFileAtomicSync(path.join(userDataPath, "window-state.json"), wsb);
    }
    const swsb = map.get("files/settings-window-state.json");
    if (swsb && Buffer.isBuffer(swsb) && swsb.length > 0) {
      writeFileAtomicSync(path.join(userDataPath, "settings-window-state.json"), swsb);
    }
  };

  d.exec("PRAGMA foreign_keys = ON");
  const tx = d.transaction(() => {
    if (clearHistory) {
      d.prepare("DELETE FROM api_calls").run();
    }
    const promptsList = parseJsonEntry(map, "data/custom_prompts.json", []);
    d.prepare("DELETE FROM custom_prompts WHERE user_id IS NULL").run();
    const ins = d.prepare(sql.CUSTOM_PROMPTS_INSERT);
    if (origin === "electron" && Array.isArray(promptsList)) {
      for (const row of promptsList) {
        if (row.user_id != null && row.user_id !== "") continue;
        insertPromptElectron(ins, row);
      }
    } else if (origin === "web" && Array.isArray(promptsList)) {
      const byName = new Map();
      for (const row of promptsList) {
        const n = row.name;
        if (!n || byName.has(n)) continue;
        byName.set(n, row);
      }
      for (const row of byName.values()) {
        insertPromptElectron(ins, row);
      }
    }
    if (restoreUsageData) {
      restoreUsageDataFromMap(d, map);
    }
  });
  try {
    writeRestoredFiles();
    if (typeof failAfter === "function") failAfter("files");
    tx();
    if (typeof failAfter === "function") failAfter("db");
  } catch (err) {
    restoreFilesFromSnapshot(snapshotDir, filePairs);
    throw err;
  }
  return { ok: true, legacyUnencrypted: opened.legacy };
}

function registerConfigBackupIpc(ipcMainRef, getDb, userDataPath, reloadConfigCallback) {
  ipcMainRef.handle("configBackup:export", async (_evt, opts) => {
    const includeUsageData = !!(opts && opts.includeUsageData);
    const passphrase = opts && opts.passphrase;
    if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new Error(`Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`);
    }
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: "Export configuration backup",
      defaultPath: `${configBackupFileStem()}.${ENCRYPTED_BACKUP_EXTENSION}`,
      filters: [
        { name: "Encrypted backup", extensions: [ENCRYPTED_BACKUP_EXTENSION] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    const map = buildElectronBackupMap(getDb, userDataPath, { includeUsageData });
    const zipBuffer = await zipMapToBuffer(map);
    const encrypted = await encryptArchive(zipBuffer, passphrase);
    writeFileAtomicSync(filePath, encrypted);
    return { ok: true, path: filePath, filename: path.basename(filePath) };
  });

  ipcMainRef.handle("configBackup:import", async (_evt, opts) => {
    const clearHistory = !!(opts && opts.clearHistory);
    const restoreUsageData = !!(opts && opts.restoreUsageData);
    const passphrase = typeof opts?.passphrase === "string" ? opts.passphrase : "";
    let filePath = opts && opts.filePath;
    if (!filePath) {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: "Restore configuration backup",
        filters: [
          { name: "Backup", extensions: [ENCRYPTED_BACKUP_EXTENSION, "zip"] },
          { name: "All files", extensions: ["*"] },
        ],
        properties: ["openFile"],
      });
      if (canceled || !filePaths || !filePaths[0]) return { ok: false, canceled: true };
      filePath = filePaths[0];
    }
    const buf = fs.readFileSync(filePath);
    const result = await applyElectronRestore(
      getDb,
      userDataPath,
      buf,
      clearHistory,
      restoreUsageData,
      passphrase,
    );
    if (typeof reloadConfigCallback === "function") reloadConfigCallback();
    return { ok: true, legacyUnencrypted: !!result?.legacyUnencrypted };
  });
}

module.exports = { registerConfigBackupIpc, buildElectronBackupMap, applyElectronRestore };
