/**
 * Account lifecycle rules for usage data. Used by src/server/routes/users.js.
 *
 * Ownership is keyed by users.id, so renaming an account keeps its history attached to it. Deleting an account:
 * - deletes the account's execution-history text (action_content), its sessions, preferences, prompts and glossary;
 * - detaches its usage metrics (api_calls.user_id and username set to NULL) so cost totals stay accurate and
 *   the rows can no longer be read by, or attributed to, any account, including one that reuses the same name.
 */

/**
 * Keep the username snapshot on usage rows in step with the account's current name.
 * @param {import("better-sqlite3").Database} db
 * @param {string} userId
 * @param {string} username
 */
function renameUsageSnapshot(db, userId, username) {
  db.prepare("UPDATE api_calls SET username = ? WHERE user_id = ?").run(username, userId);
}

/**
 * Delete a user account under the policy above, in one transaction.
 * @param {import("better-sqlite3").Database} db
 * @param {string} userId
 * @returns {number} rows deleted from users (0 or 1)
 */
function deleteUserAndDetachUsage(db, userId) {
  const run = db.transaction(() => {
    db.prepare(
      "DELETE FROM action_content WHERE api_call_id IN (SELECT id FROM api_calls WHERE user_id = ?)",
    ).run(userId);
    db.prepare("UPDATE api_calls SET user_id = NULL, username = NULL WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM user_preferences WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM custom_prompts WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM glossary_terms WHERE user_id = ?").run(userId);
    return db.prepare("DELETE FROM users WHERE id = ?").run(userId).changes;
  });
  return run();
}

module.exports = { renameUsageSnapshot, deleteUserAndDetachUsage };
