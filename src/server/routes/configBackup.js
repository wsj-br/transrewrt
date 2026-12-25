/**
 * Admin-only configuration backup: POST /config/backup, POST /config/backup/restore
 */

const express = require("express");
const multer = require("multer");
const { buildEncryptedWebBackup, applyWebRestore } = require("../utils/configBackupOps.js");
const { configBackupFileStem } = require("../../shared/configBackup/zipUtils.js");
const { MIN_PASSPHRASE_LENGTH, ENCRYPTED_BACKUP_EXTENSION } = require("../../shared/configBackup/constants.js");

function requireAdmin(req, res, next) {
  if (req.authSession?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

/**
 * @param {object} configFile - createConfigFile result + file-only readers/writers
 * @param {function} getDb
 * @param {object} appDb - mergeUserPreferencesData, promptTargetLanguageToDb, seedDefaultAdmin
 * @param {string} dataDir
 * @param {string} defaultConfigPath
 * @param {object} log
 */
module.exports = function createConfigBackupRouter(configFile, getDb, appDb, dataDir, defaultConfigPath, log) {
  const router = express.Router();

  router.post("/config/backup", requireAdmin, async (req, res) => {
    try {
      const includeUsageData = req.body?.includeUsageData === true || req.query?.includeUsageData === "true";
      const passphrase = req.body?.passphrase;
      if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH) {
        return res.status(400).json({
          error: `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters`,
        });
      }
      const encrypted = await buildEncryptedWebBackup(
        {
          getDb,
          readConfigFileOnly: configFile.readConfigFileOnly,
          readStateFileOnly: configFile.readStateFileOnly,
          dataDir,
          includeUsageData,
        },
        passphrase,
      );
      const stem = configBackupFileStem();
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${stem}.${ENCRYPTED_BACKUP_EXTENSION}"`,
      );
      res.send(encrypted);
    } catch (err) {
      log.error("[BACKUP] POST backup: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.post(
    "/config/backup/restore",
    requireAdmin,
    upload.single("file"),
    async (req, res) => {
      try {
        if (!req.file || !req.file.buffer) {
          return res.status(400).json({ error: "ZIP file required (field name: file)" });
        }
        const clearHistory =
          req.body?.clearHistory === "true" ||
          req.body?.clearHistory === true ||
          req.body?.clear_execution_data === "true";
        const restoreUsageData =
          req.body?.restoreUsageData === "true" || req.body?.restoreUsageData === true;
        const passphrase = typeof req.body?.passphrase === "string" ? req.body.passphrase : "";

        const ctx = {
          getDb,
          writeConfigFileOnly: configFile.writeConfigFileOnly,
          writeStateFileOnly: configFile.writeStateFileOnly,
          mergeUserPreferencesData: appDb.mergeUserPreferencesData,
          stripStateKeysAndDeprecated: configFile.stripStateKeysAndDeprecated,
          promptTargetLanguageToDb: appDb.promptTargetLanguageToDb,
          dataDir,
          defaultConfigPath,
          configFile,
          seedDefaultAdmin: appDb.seedDefaultAdmin,
        };

        const result = await applyWebRestore(ctx, req.file.buffer, {
          clearHistory,
          restoreUsageData,
          passphrase,
        });
        log.info("[BACKUP] Restore completed successfully");
        res.json({ ok: true, legacyUnencrypted: !!result?.legacyUnencrypted });
      } catch (err) {
        log.error("[BACKUP] Restore failed: " + err.message, { stack: err.stack });
        res.status(400).json({ error: err.message || "Restore failed" });
      }
    },
  );

  return router;
};
