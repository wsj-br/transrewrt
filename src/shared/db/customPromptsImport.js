/**
 * Transactional custom-prompt import shared by Electron (user_id NULL) and the web server (user_id = ?).
 *
 * Every row is validated and normalised before the database is touched. Replace mode deletes the
 * scope's existing prompts and inserts the new set inside the same transaction, so a malformed row
 * or a write failure leaves the previous prompts intact.
 */

const { sql, promptTargetLanguageToDb } = require("./appSchema.js");

const DEFAULT_TEMPERATURE = 0.4;
const DEFAULT_OUTPUT_DESCRIPTION = "transformed";

function normalizePromptRow(p, now) {
  const instructions =
    typeof p.instructions === "string" ? p.instructions : JSON.stringify(p.instructions || []);
  const promptInstructions =
    p.prompt_instructions != null && String(p.prompt_instructions).trim()
      ? String(p.prompt_instructions).trim()
      : null;
  return {
    name: String(p.name),
    role: p.role || "",
    instructions,
    outputDescription: p.output_description ?? DEFAULT_OUTPUT_DESCRIPTION,
    temperature: p.temperature ?? DEFAULT_TEMPERATURE,
    targetLanguage: promptTargetLanguageToDb(p.target_language),
    promptInstructions,
    createdAt: p.created_at || now,
  };
}

/**
 * Import prompts into one scope.
 * @param {import("better-sqlite3").Database} db
 * @param {object} options
 * @param {string|null} [options.userId] - null selects the single-user (Electron) scope.
 * @param {Array<object>} options.prompts
 * @param {"merge"|"replace"} [options.mode="merge"]
 * @param {string} [options.now] - ISO timestamp for updated_at (defaults to current time).
 * @returns {{ count: number, skipped: number }}
 */
function importCustomPrompts(db, { userId = null, prompts, mode = "merge", now = new Date().toISOString() }) {
  if (!Array.isArray(prompts)) throw new TypeError("prompts must be an array");
  if (mode !== "merge" && mode !== "replace") throw new TypeError(`Unsupported import mode: ${mode}`);

  const scoped = userId != null;
  const scopeArgs = scoped ? [userId] : [];
  const rows = [];
  let skipped = 0;
  for (const p of prompts) {
    if (!p || typeof p !== "object" || !p.name) {
      skipped++;
      continue;
    }
    rows.push(normalizePromptRow(p, now));
  }

  const deleteAll = db.prepare(scoped ? sql.CUSTOM_PROMPTS_DELETE_ALL_FOR_USER : sql.CUSTOM_PROMPTS_DELETE_ALL);
  const findId = db.prepare(scoped ? sql.CUSTOM_PROMPTS_FIND_ID_BY_NAME_FOR_USER : sql.CUSTOM_PROMPTS_FIND_ID_BY_NAME);
  const insert = db.prepare(sql.CUSTOM_PROMPTS_INSERT);
  const update = db.prepare(scoped ? sql.CUSTOM_PROMPTS_UPDATE_BY_NAME_FOR_USER : sql.CUSTOM_PROMPTS_UPDATE_BY_NAME);

  const apply = db.transaction(() => {
    if (mode === "replace") deleteAll.run(...scopeArgs);
    let count = 0;
    for (const r of rows) {
      // Lookup in both modes: in replace mode a repeated name in the payload updates the earlier row.
      const existing = findId.get(r.name, ...scopeArgs);
      if (existing) {
        update.run(
          r.role,
          r.instructions,
          r.outputDescription,
          r.temperature,
          r.targetLanguage,
          r.promptInstructions,
          now,
          r.name,
          ...scopeArgs,
        );
      } else {
        insert.run(
          r.name,
          r.role,
          r.instructions,
          r.outputDescription,
          r.temperature,
          r.targetLanguage,
          r.promptInstructions,
          r.createdAt,
          now,
          userId,
        );
      }
      count++;
    }
    return count;
  });

  return { count: apply(), skipped };
}

module.exports = { importCustomPrompts, normalizePromptRow };
