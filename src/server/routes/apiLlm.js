/**
 * Authenticated LLM routes: GET /api/llm/models, GET /api/llm/model-scores,
 * POST /api/llm/stream (SSE).
 *
 * POST /api/llm/stream records the call on the server before the provider is called, finalizes it when the
 * stream completes, aborts, fails, or times out, and refuses the request when the database is unavailable.
 */

const { randomUUID } = require("crypto");
const express = require("express");
const {
  mergeKeys,
  getAllModels,
  streamCompletion,
  resolveEngine,
} = require("../../shared/llm");
const { getModelScores } = require("../../shared/modelBenchmarks/modelScores");
const { validateLlmStreamBody, recordedCallLabels } = require("../../shared/llm/streamRequest");
const { createStreamDeadline } = require("../../shared/llm/deadlines");
const { CALL_STATUS, startLlmCall, finishLlmCall } = require("../../shared/llm/callRecorder");
const { stripPromptWrapperTags } = require("../../shared/llm/stripPromptWrapperTags.js");
const { createRateLimiter, createConcurrencyLimiter } = require("../../shared/admission");

const STREAM_RATE_PER_MINUTE = 60;
const STREAM_CONCURRENCY_PER_USER = 3;
const STREAM_CONCURRENCY_TOTAL = 32;
const STREAM_RETRY_AFTER_SECONDS = 5;

/** Text of the last user message, without the prompt wrapper tags. This is what the history shows as input. */
function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") return stripPromptWrapperTags(messages[i].content);
  }
  return "";
}

function tokensPerSecond(usage, durationMs) {
  if (!usage || !(durationMs > 0)) return null;
  const tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);
  return tokens / (durationMs / 1000);
}

/**
 * @param {() => object} readConfig
 * @param {(req: import('express').Request, res: import('express').Response) => void} setSessionRefreshCookie
 * @param {object} log
 * @param {string} dataDir writable directory for the benchmark score cache
 * @param {{
 *   getDb?: () => import('better-sqlite3').Database | null,
 *   streamCompletion?: typeof streamCompletion,
 *   mergeKeys?: typeof mergeKeys,
 *   resolveEngine?: typeof resolveEngine,
 *   createDeadline?: typeof createStreamDeadline,
 * }} [deps] injectable for tests; production passes only getDb
 */
module.exports = function createApiLlmRouter(
  readConfig,
  setSessionRefreshCookie,
  log,
  dataDir,
  deps = {},
) {
  const router = express.Router();
  const getDb = deps.getDb || (() => null);
  const runStream = deps.streamCompletion || streamCompletion;
  const readKeys = deps.mergeKeys || mergeKeys;
  const checkEngine = deps.resolveEngine || resolveEngine;
  const makeDeadline = deps.createDeadline || createStreamDeadline;

  const streamRateLimit = createRateLimiter({
    windowMs: 60_000,
    max: STREAM_RATE_PER_MINUTE,
    keyFn: (req) => req.authSession?.userId || req.ip || null,
    message: "Too many LLM requests. Wait before trying again.",
  });
  const streamSlots = createConcurrencyLimiter({
    maxTotal: STREAM_CONCURRENCY_TOTAL,
    maxPerKey: STREAM_CONCURRENCY_PER_USER,
  });

  router.get("/llm/models", async (req, res) => {
    try {
      setSessionRefreshCookie(req, res);
      const keysMap = readKeys(readConfig());
      const models = await getAllModels(keysMap);
      res.json({ data: models });
    } catch (err) {
      log.error("[API] GET /api/llm/models: " + err.message, {
        stack: err.stack,
      });
      res.status(500).json({ error: err.message || "Failed to list models" });
    }
  });

  async function respondWithModelScores(req, res, models, refresh) {
    try {
      setSessionRefreshCookie(req, res);
      let list = Array.isArray(models) && models.length > 0 ? models : null;
      if (!list) {
        const keysMap = readKeys(readConfig());
        list = await getAllModels(keysMap);
      }
      const result = await getModelScores(list, { cacheDir: dataDir, refresh });
      res.json(result);
    } catch (err) {
      log.error("[API] /api/llm/model-scores: " + err.message, {
        stack: err.stack,
      });
      res.status(500).json({ error: err.message || "Failed to score models" });
    }
  }

  router.get("/llm/model-scores", (req, res) => {
    const refresh = req.query.refresh === "1" || req.query.refresh === "true";
    return respondWithModelScores(req, res, null, refresh);
  });

  router.post("/llm/model-scores", (req, res) => {
    const refresh = req.body?.refresh === true || req.query.refresh === "1";
    return respondWithModelScores(req, res, req.body?.models, refresh);
  });

  router.post("/llm/stream", streamRateLimit, async (req, res) => {
    const parsed = validateLlmStreamBody(req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json({ error: parsed.error });
    }
    const { canonicalModelId, messages, temperature, operation, keepHistory, meta } = parsed.value;

    const keysMap = readKeys(readConfig());
    try {
      checkEngine(canonicalModelId, keysMap);
    } catch (e) {
      return res.status(400).json({ error: e.message || "Invalid model id" });
    }

    // Record first: a call that cannot be recorded must not reach the provider.
    const db = getDb();
    if (!db) {
      return res.status(503).json({ error: "Database unavailable" });
    }

    const userId = req.authSession?.userId ?? null;
    const slot = streamSlots.tryAcquire(userId || req.ip || "anonymous");
    if (!slot.release) {
      res.setHeader("Retry-After", String(STREAM_RETRY_AFTER_SECONDS));
      const busyTotal = slot.reason === "total";
      return res.status(busyTotal ? 503 : 429).json({
        error: busyTotal
          ? "The server is busy with other LLM requests. Try again shortly."
          : "You already have LLM requests running. Wait for one to finish.",
        retryAfterSeconds: STREAM_RETRY_AFTER_SECONDS,
      });
    }

    const requestId = randomUUID();
    const labels = recordedCallLabels(operation, meta);
    try {
      startLlmCall(db, {
        requestId,
        userId,
        username: req.authSession?.username ?? null,
        operation: labels.type,
        model: canonicalModelId,
        sourceLang: meta.sourceLang,
        targetLang: meta.targetLang,
        rewriteMode: meta.rewriteMode,
        transformPrompt: labels.transformPrompt,
        inputText: lastUserText(messages),
        keepHistory,
      });
    } catch (err) {
      slot.release();
      log.error("[API] POST /api/llm/stream: could not record call: " + err.message, { stack: err.stack });
      return res.status(500).json({ error: "Could not record the call" });
    }

    const startedAt = Date.now();
    const ac = new AbortController();
    // Abort upstream LLM only when the *response* is torn down (client disconnect / tab close).
    // Do NOT use req.on("close"/"aborted"): with POST + express.json(), the request stream can
    // emit "close" after the body is consumed while the client is still reading the SSE response,
    // which aborts the stream immediately and breaks web translation (Electron uses IPC, not this route).
    const onResClose = () => ac.abort();
    res.on("close", onResClose);
    const deadline = makeDeadline({ parentSignal: ac.signal });

    let outputText = "";
    let finished = false;
    const finish = (outcome) => {
      if (finished) return;
      finished = true;
      const durationMs = Date.now() - startedAt;
      try {
        finishLlmCall(db, requestId, {
          ...outcome,
          durationMs,
          tps: outcome.usage ? tokensPerSecond(outcome.usage, durationMs) : null,
          outputText,
        });
      } catch (err) {
        log.error("[API] could not finalize call " + requestId + ": " + err.message, { stack: err.stack });
      }
    };

    try {
      res.status(200);
      // Refresh session cookie before any flush - Set-Cookie cannot be sent after headers are sent.
      setSessionRefreshCookie(req, res);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      const result = await runStream(
        canonicalModelId,
        messages,
        { keysMap, temperature, signal: deadline.signal, deadline },
        {
          onText: (piece) => {
            outputText += piece;
          },
          onSseLine: (line) => {
            if (!res.writableEnded) {
              res.write(`${line}\n\n`);
            }
          },
        },
      );
      if (result.aborted) {
        finish({ status: CALL_STATUS.ABORTED });
      } else {
        finish({
          status: CALL_STATUS.OK,
          usage: result.usage,
          costKnown: result.usage?.cost_known === true,
          generationId: result.generationId,
        });
      }
    } catch (err) {
      if (deadline.expiredKind()) {
        finish({ status: CALL_STATUS.TIMEOUT, errorMessage: err.message });
      } else if (ac.signal.aborted) {
        finish({ status: CALL_STATUS.ABORTED });
      } else {
        finish({ status: CALL_STATUS.ERROR, errorMessage: err.message });
      }
      log.error("[API] POST /api/llm/stream: " + err.message, {
        stack: err.stack,
      });
      if (!res.writableEnded && !res.destroyed) {
        const payload = {
          error: {
            message: err.message,
            code: err.status,
          },
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    } finally {
      deadline.dispose();
      res.off("close", onResClose);
      slot.release();
      finish({ status: CALL_STATUS.ERROR, errorMessage: "Stream ended without a result" });
      if (!res.writableEnded) res.end();
    }
  });

  return router;
};
