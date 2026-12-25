/**
 * Server-side call recorder shared by the web route and Electron main process.
 *
 * Lifecycle: `startLlmCall` writes a `running` row before any provider call, so a stream that cannot be recorded
 * never spends. `finishLlmCall` finalizes usage, cost, and status in one transaction when the stream completes,
 * aborts, fails, or times out. `recoverInterruptedLlmCalls` runs at startup and marks rows a crash left as running.
 *
 * Client-authored values are never trusted for cost or tokens. Text statistics are computed here.
 */

const { sql } = require("../db/appSchema.js");
const { isHistoryDisabledByEnv } = require("../historyEnv.js");

const CALL_STATUS = Object.freeze({
  RUNNING: "running",
  OK: "ok",
  ABORTED: "aborted",
  ERROR: "error",
  TIMEOUT: "timeout",
  INTERRUPTED: "interrupted",
});

const MAX_ERROR_CHARS = 500;

/** Same counting rules as the renderer's getTextStats, so the dashboard numbers do not change. */
function getTextStats(text) {
  const s = typeof text === "string" ? text : "";
  const trimmed = s.trim();
  const chars = s.length;
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  const paragraphs = trimmed ? s.split(/\n\s*\n/).filter((p) => p.trim()).length : 0;
  return { chars, words, paragraphs };
}

/**
 * Insert the running row (and the input text, when history is kept) before the provider is called.
 * @param {import("better-sqlite3").Database} db
 * @param {{
 *   requestId: string, userId?: string|null, username?: string|null, operation: string,
 *   model?: string, sourceLang?: string|null, targetLang?: string|null, rewriteMode?: string|null,
 *   transformPrompt?: string|null, inputText?: string, keepHistory?: boolean, timestamp?: string
 * }} input
 */
function startLlmCall(db, input) {
  const {
    requestId,
    userId = null,
    username = null,
    operation,
    model = "",
    sourceLang = "",
    targetLang = "",
    rewriteMode = "",
    transformPrompt = null,
    inputText = "",
    keepHistory = false,
    timestamp = new Date().toISOString(),
  } = input;
  if (!requestId) throw new Error("requestId is required");
  const inputStats = getTextStats(inputText);
  const insertCall = db.prepare(`
    INSERT INTO api_calls (
      timestamp, type, model, source_lang, target_lang, rewrite_mode, transform_prompt,
      username, input_chars, input_words, input_paragraphs, user_id, request_id, status, cost_known
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `);
  const run = db.transaction(() => {
    const info = insertCall.run(
      timestamp,
      operation,
      model,
      sourceLang || "",
      targetLang || "",
      rewriteMode || "",
      transformPrompt,
      username,
      inputStats.chars,
      inputStats.words,
      inputStats.paragraphs,
      userId,
      requestId,
      CALL_STATUS.RUNNING,
    );
    if (keepHistory && !isHistoryDisabledByEnv()) {
      db.prepare(sql.INSERT_ACTION_CONTENT).run(info.lastInsertRowid, String(inputText), "");
    }
  });
  run();
}

/**
 * Finalize a recorded call. Cost is stored only when it is known; an unknown cost is NULL so totals never
 * include a guess.
 * @param {import("better-sqlite3").Database} db
 * @param {string} requestId
 * @param {{
 *   status: string, usage?: object|null, costKnown?: boolean, generationId?: string|null,
 *   durationMs?: number|null, tps?: number|null, outputText?: string, errorMessage?: string|null
 * }} outcome
 * @returns {boolean} true when a running row was found and updated
 */
function finishLlmCall(db, requestId, outcome) {
  const {
    status,
    usage = null,
    costKnown = false,
    generationId = null,
    durationMs = null,
    tps = null,
    outputText = "",
    errorMessage = null,
  } = outcome;
  if (!Object.values(CALL_STATUS).includes(status) || status === CALL_STATUS.RUNNING) {
    throw new Error(`invalid final call status: ${status}`);
  }
  const outputStats = getTextStats(outputText);
  const known = costKnown === true && usage != null;
  const run = db.transaction(() => {
    const row = db.prepare("SELECT id FROM api_calls WHERE request_id = ? AND status = ?").get(requestId, CALL_STATUS.RUNNING);
    if (!row) return false;
    db.prepare(`
      UPDATE api_calls SET
        status = ?, prompt_tokens = ?, completion_tokens = ?, cost = ?, cost_known = ?,
        generation_id = ?, duration_ms = ?, tps = ?,
        output_chars = ?, output_words = ?, output_paragraphs = ?, error_message = ?
      WHERE id = ?
    `).run(
      status,
      usage?.prompt_tokens ?? null,
      usage?.completion_tokens ?? null,
      known ? Number(usage.cost) || 0 : null,
      known ? 1 : 0,
      generationId,
      durationMs,
      tps,
      outputStats.chars,
      outputStats.words,
      outputStats.paragraphs,
      errorMessage ? String(errorMessage).slice(0, MAX_ERROR_CHARS) : null,
      row.id,
    );
    db.prepare("UPDATE action_content SET output_text = ? WHERE api_call_id = ?").run(String(outputText), row.id);
    return true;
  });
  return run();
}

/**
 * Startup recovery: a row still `running` was left by a crash or restart mid-stream. Mark it interrupted.
 * Its cost stays unknown, because the provider's final cost is not available.
 * @param {import("better-sqlite3").Database} db
 * @returns {number} rows marked interrupted
 */
function recoverInterruptedLlmCalls(db) {
  const info = db.prepare("UPDATE api_calls SET status = ? WHERE status = ?").run(CALL_STATUS.INTERRUPTED, CALL_STATUS.RUNNING);
  return info.changes;
}

module.exports = {
  CALL_STATUS,
  getTextStats,
  startLlmCall,
  finishLlmCall,
  recoverInterruptedLlmCalls,
};
