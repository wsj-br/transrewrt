/**
 * Routes: GET /api/calls/total-cost, summary-*, all, history, delete-by-model, DELETE /api/calls, DELETE /api/calls/history
 * Uses src/shared/db/appSchema.js for SQL and buildWhereFromTo.
 */

const express = require("express");
const {
  buildWhereFromTo,
  buildExecutionHistoryWhere,
  sql,
  replaceWhere,
  prepareGetAllCallsSql,
} = require("../../shared/db/appSchema.js");
const { isHistoryDisabledByEnv } = require("../../shared/historyEnv.js");
const { requireUser, requireAdmin } = require("../utils/authMiddleware.js");

/**
 * @param {function} getDb
 * @param {function} setSessionRefreshCookie
 * @param {object} log
 */
module.exports = function createCallsRouter(getDb, setSessionRefreshCookie, log) {
  const router = express.Router();

  /**
   * Ownership scope for dashboard and export reads. Non-admins always see only rows owned by their user_id
   * (?username= is ignored). Admins see every row unless ?username= names an account; that name is resolved to
   * its immutable id, so a renamed or reused name cannot pull in another account's rows.
   */
  function ownershipScope(db, req) {
    if (req.authSession?.role === "admin") {
      const q = req.query.username;
      if (q == null || String(q).trim() === "") return null;
      const row = db.prepare("SELECT id FROM users WHERE LOWER(username) = LOWER(?)").get(String(q).trim());
      return { userId: row?.id ?? null };
    }
    return { userId: req.authSession?.userId ?? null };
  }

  /** Execution history is always the signed-in user's own rows, even for admins. */
  function historyScope(req) {
    return { userId: req.authSession?.userId ?? null };
  }

  router.get("/calls/total-cost", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = buildWhereFromTo(req.query.from, req.query.to, ownershipScope(db, req));
      const sqlStr = where ? "SELECT COALESCE(SUM(cost), 0) AS total_cost FROM api_calls" + where : sql.GET_TOTAL_COST;
      const row = where ? db.prepare(sqlStr).get(...params) : db.prepare(sqlStr).get();
      const total_cost = row?.total_cost ?? 0;
      res.json({ total_cost });
    } catch (err) {
      log.error("[API] GET /api/calls/total-cost - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/summary-by-function", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = buildWhereFromTo(req.query.from, req.query.to, ownershipScope(db, req));
      const rows = db.prepare(replaceWhere(sql.GET_SUMMARY_BY_FUNCTION, where)).all(...params);
      const totalCalls = rows.reduce((s, r) => s + r.calls, 0);
      const totalCost = rows.reduce((s, r) => s + (r.cost || 0), 0);
      rows.push({ function: "Total", calls: totalCalls, cost: totalCost });
      res.json({ rows });
    } catch (err) {
      log.error("[API] GET /api/calls/summary-by-function - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  function fullWhereForType(type, from, to, scope) {
    const { where, params } = buildWhereFromTo(from, to, scope);
    const andPart = where ? where.replace(" WHERE ", "") : "";
    return { where: " WHERE type = '" + type + "'" + (andPart ? " AND " + andPart : ""), params };
  }

  router.get("/calls/summary-by-model", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = buildWhereFromTo(req.query.from, req.query.to, ownershipScope(db, req));
      const rows = db.prepare(replaceWhere(sql.GET_SUMMARY_BY_MODEL, where)).all(...params);
      let weightedTpsNum = 0;
      let weightedTpsDenom = 0;
      const totals = rows.reduce(
        (acc, r) => {
          const tc = r.translation_calls || 0;
          const rc = r.rewrite_calls || 0;
          const trc = r.transform_calls || 0;
          const totalCalls = tc + rc + trc;
          const avgTps =
            r.avg_tps != null && Number(r.avg_tps) > 0 ? Number(r.avg_tps) : null;
          if (avgTps != null && totalCalls > 0) {
            weightedTpsNum += avgTps * totalCalls;
            weightedTpsDenom += totalCalls;
          }
          return {
            translation_calls: acc.translation_calls + tc,
            rewrite_calls: acc.rewrite_calls + rc,
            transform_calls: acc.transform_calls + trc,
            translation_cost: acc.translation_cost + (r.translation_cost || 0),
            rewrite_cost: acc.rewrite_cost + (r.rewrite_cost || 0),
            transform_cost: acc.transform_cost + (r.transform_cost || 0),
          };
        },
        {
          translation_calls: 0,
          rewrite_calls: 0,
          transform_calls: 0,
          translation_cost: 0,
          rewrite_cost: 0,
          transform_cost: 0,
        },
      );
      const totalAvgTps =
        weightedTpsDenom > 0 ? weightedTpsNum / weightedTpsDenom : null;
      rows.push({ model: "Total", ...totals, avg_tps: totalAvgTps });
      res.json({ rows });
    } catch (err) {
      log.error("[API] GET /api/calls/summary-by-model - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/summary-by-day", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = buildWhereFromTo(req.query.from, req.query.to, ownershipScope(db, req));
      const rows = db.prepare(replaceWhere(sql.GET_SUMMARY_BY_DAY, where)).all(...params);
      res.json({ rows });
    } catch (err) {
      log.error("[API] GET /api/calls/summary-by-day - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/summary-by-target-lang", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = fullWhereForType("translate", req.query.from, req.query.to, ownershipScope(db, req));
      const rows = db.prepare(replaceWhere(sql.GET_SUMMARY_BY_TARGET_LANG, where)).all(...params);
      res.json({ rows });
    } catch (err) {
      log.error("[API] GET /api/calls/summary-by-target-lang - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/summary-by-rewrite-mode", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = fullWhereForType("rewrite", req.query.from, req.query.to, ownershipScope(db, req));
      const rows = db.prepare(replaceWhere(sql.GET_SUMMARY_BY_REWRITE_MODE, where)).all(...params);
      res.json({ rows });
    } catch (err) {
      log.error("[API] GET /api/calls/summary-by-rewrite-mode - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/summary-by-transform-prompt", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = fullWhereForType("transform", req.query.from, req.query.to, ownershipScope(db, req));
      const rows = db.prepare(replaceWhere(sql.GET_SUMMARY_BY_TRANSFORM_PROMPT, where)).all(...params);
      res.json({ rows });
    } catch (err) {
      log.error("[API] GET /api/calls/summary-by-transform-prompt - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/history", (req, res) => {
    if (isHistoryDisabledByEnv()) {
      return res.status(403).json({ error: "Execution history is disabled by the server administrator." });
    }
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { whereClause, params } = buildExecutionHistoryWhere(req.query.from, req.query.to, historyScope(req), "a");
      const base = replaceWhere(sql.GET_EXECUTION_HISTORY, whereClause);
      const rawLim = req.query.limit != null ? parseInt(req.query.limit, 10) : NaN;
      const lim =
        Number.isFinite(rawLim) && rawLim > 0 ? Math.min(500, Math.floor(rawLim)) : null;
      const q = lim != null ? `${base} LIMIT ?` : base;
      const rows = lim != null ? db.prepare(q).all(...params, lim) : db.prepare(q).all(...params);
      res.json({ rows });
    } catch (err) {
      log.error("[API] GET /api/calls/history - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/all", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = buildWhereFromTo(req.query.from, req.query.to, ownershipScope(db, req));
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
      const sortKey = req.query.sort != null ? String(req.query.sort) : "id";
      const sortDir = req.query.dir === "asc" ? "asc" : "desc";
      const total = db.prepare(replaceWhere(sql.COUNT_API_CALLS, where)).get(...params)?.total ?? 0;
      const offset = (page - 1) * pageSize;
      const rows = db.prepare(prepareGetAllCallsSql(where, sortKey, sortDir)).all(...params, pageSize, offset);
      res.json({ rows, total, page, pageSize });
    } catch (err) {
      log.error("[API] GET /api/calls/all - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/export", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = buildWhereFromTo(req.query.from, req.query.to, ownershipScope(db, req));
      const limit = Math.min(10000, Math.max(1, parseInt(req.query.limit, 10) || 10000));
      const stmt = db.prepare(replaceWhere(sql.GET_ALL_CALLS_EXPORT, where));
      const rows = stmt.all(...params).slice(0, limit);
      res.json({ rows });
    } catch (err) {
      log.error("[API] GET /api/calls/export - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  router.get("/calls/summary-by-day-paginated", (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    try {
      const { where, params } = buildWhereFromTo(req.query.from, req.query.to, ownershipScope(db, req));
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 50));
      const total = db.prepare(replaceWhere(sql.COUNT_DISTINCT_DAYS, where)).get(...params)?.total ?? 0;
      const offset = (page - 1) * pageSize;
      const rows = db.prepare(replaceWhere(sql.GET_SUMMARY_BY_DAY_PAGINATED, where)).all(...params, pageSize, offset);
      res.json({ rows, total, page, pageSize });
    } catch (err) {
      log.error("[API] GET /api/calls/summary-by-day-paginated - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * Destructive routes. Self-service routes act only on the caller's user_id; request bodies and query strings
   * cannot widen the scope. Global deletes live under /api/admin and require the admin role.
   */

  /** Optional "delete older than" cutoff. Query values that are not plain strings are ignored. */
  function cutoffFromQuery(query) {
    const from = typeof query.from === "string" && query.from ? query.from : null;
    const to = typeof query.to === "string" && query.to ? query.to : null;
    return from || to;
  }

  router.post("/calls/delete-by-model", requireUser, (req, res) => {
    setSessionRefreshCookie(req, res);
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    const model =
      req.body && req.body.model != null ? String(req.body.model).trim() : "";
    if (!model) {
      return res.status(400).json({ error: "Model name is required" });
    }
    try {
      const result = db.prepare(sql.DELETE_API_CALLS_BY_MODEL_FOR_USER).run(req.authSession.userId, model);
      res.json({ success: true, deleted: result.changes });
    } catch (err) {
      log.error("[API] POST /api/calls/delete-by-model - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  /** Self-service: deletes the caller's usage rows (and their content via cascade), optionally older than a cutoff. */
  router.delete("/calls", requireUser, (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    const cutoff = cutoffFromQuery(req.query);
    const userId = req.authSession.userId;
    try {
      const run = () => {
        if (!cutoff) {
          db.prepare(sql.DELETE_API_CALLS_FOR_USER).run(userId);
        } else {
          db.prepare(sql.DELETE_API_CALLS_BEFORE_FOR_USER).run(userId, cutoff);
        }
      };
      db.transaction(run)();
      res.json({ success: true });
    } catch (err) {
      log.error("[API] DELETE /api/calls - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  /** Self-service: removes the caller's execution-history text. Usage metrics are kept. Used when history is disabled. */
  router.delete("/calls/history", requireUser, (req, res) => {
    setSessionRefreshCookie(req, res);
    if (isHistoryDisabledByEnv()) {
      return res.status(403).json({ error: "Execution history is disabled by the server administrator." });
    }
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    const cutoff = cutoffFromQuery(req.query);
    const userId = req.authSession.userId;
    try {
      if (!cutoff) {
        db.prepare(sql.DELETE_ACTION_CONTENT_FOR_USER).run(userId);
      } else {
        db.prepare(sql.DELETE_ACTION_CONTENT_BEFORE_FOR_USER).run(userId, cutoff);
      }
      res.json({ success: true });
    } catch (err) {
      log.error("[API] DELETE /api/calls/history - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  /** Admin only: deletes usage rows for every account. Distinct path from the self-service DELETE /api/calls. */
  router.delete("/admin/calls", requireAdmin, (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    const cutoff = cutoffFromQuery(req.query);
    try {
      const run = () => {
        if (!cutoff) {
          db.prepare(sql.DELETE_API_CALLS).run();
        } else {
          db.prepare(sql.DELETE_API_CALLS_BEFORE).run(cutoff);
        }
      };
      db.transaction(run)();
      res.json({ success: true });
    } catch (err) {
      log.error("[API] DELETE /api/admin/calls - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  /** Admin only: deletes execution-history text for every account. */
  router.delete("/admin/calls/history", requireAdmin, (req, res) => {
    const db = getDb();
    if (!db) return res.status(503).json({ error: "Database unavailable" });
    const cutoff = cutoffFromQuery(req.query);
    try {
      if (!cutoff) {
        db.prepare(sql.DELETE_ACTION_CONTENT_ALL).run();
      } else {
        db.prepare(sql.DELETE_ACTION_CONTENT_BEFORE).run(cutoff);
      }
      res.json({ success: true });
    } catch (err) {
      log.error("[API] DELETE /api/admin/calls/history - Error: " + err.message, { stack: err.stack });
      res.status(500).json({ error: err.message });
    }
  });

  return router;
};
