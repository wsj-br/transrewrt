/**
 * IPC: llm:stream, llm:abort, llm:models - streams LLM completions to renderer via llm:chunk / llm:end / llm:error.
 *
 * llm:stream records the call in the main-process database before the provider is called, using the same
 * recorder as the web route. The renderer never writes call records.
 */

const os = require("os");
const { randomUUID } = require("crypto");
const {
  mergeKeys,
  getAllModels,
  streamCompletion,
  fetchOpenRouterGenerationUsageWithStatus,
} = require("../../shared/llm");
const { streamTextChunkToString } = require("../../shared/llm/streamDeltaContent");
const { isValidGenerationId } = require("../../shared/llm/generationId");
const { getModelScores } = require("../../shared/modelBenchmarks/modelScores");
const { validateLlmStreamBody, recordedCallLabels } = require("../../shared/llm/streamRequest");
const { createStreamDeadline } = require("../../shared/llm/deadlines");
const { CALL_STATUS, startLlmCall, finishLlmCall } = require("../../shared/llm/callRecorder");
const { stripPromptWrapperTags } = require("../../shared/llm/stripPromptWrapperTags.js");
const { createConcurrencyLimiter } = require("../../shared/admission");

const ELECTRON_STREAM_CONCURRENCY = 8;

/** Desktop has no login. Calls are attributed to the OS account, as the history view has always done. */
function localUsername() {
  try {
    return os.userInfo().username || "User";
  } catch {
    return "User";
  }
}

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
 * @param {import("electron").IpcMain} ipcMain
 * @param {() => object} getConfigCache
 * @param {() => string} getCacheDir
 * @param {() => import('better-sqlite3').Database | null} [getDb] main-process database for call records
 */
function registerLlmIpc(ipcMain, getConfigCache, getCacheDir, getDb = () => null) {
  /** @type {Map<string, AbortController>} */
  const abortByRequest = new Map();
  /** Models from the last successful list, so scoring does not start a second catalog fetch. */
  let lastListedModels = [];
  const streamSlots = createConcurrencyLimiter({
    maxTotal: ELECTRON_STREAM_CONCURRENCY,
    maxPerKey: ELECTRON_STREAM_CONCURRENCY,
  });

  ipcMain.handle("llm:models", async () => {
    const keysMap = mergeKeys(getConfigCache());
    const models = await getAllModels(keysMap);
    lastListedModels = models;
    return models;
  });

  ipcMain.handle("llm:modelScores", async (_event, payload) => {
    try {
      const refresh = payload && payload.refresh === true;
      const fromClient = Array.isArray(payload?.models) ? payload.models : [];
      let models = fromClient.length > 0 ? fromClient : lastListedModels;
      if (!models.length) {
        const keysMap = mergeKeys(getConfigCache());
        models = await getAllModels(keysMap);
        lastListedModels = models;
      }
      return await getModelScores(models, { cacheDir: getCacheDir(), refresh });
    } catch (err) {
      console.error("[llm:modelScores]", err);
      return {
        scores: {},
        sources: null,
        warnings: [err?.message || String(err)],
      };
    }
  });

  /**
   * OpenRouter cost lookup for one generation. The renderer never receives the API key: it sends a generation ID
   * and a model ID, and gets back the HTTP status and parsed usage. Network errors reject, so the caller can retry.
   * @param {{ generationId?: unknown, modelId?: unknown }} payload
   * @returns {Promise<{ status: number, usage: object | null }>}
   */
  ipcMain.handle("llm:getGenerationUsage", async (_event, payload) => {
    const generationId = payload?.generationId;
    const modelId = typeof payload?.modelId === "string" ? payload.modelId : "";
    if (!isValidGenerationId(generationId)) return { status: 400, usage: null };
    if (modelId && !modelId.startsWith("openrouter/")) return { status: 0, usage: null };
    const key = mergeKeys(getConfigCache()).openrouter_api_key;
    return fetchOpenRouterGenerationUsageWithStatus(key, generationId);
  });

  ipcMain.handle("llm:abort", async (_, { requestId }) => {
    if (!requestId) return false;
    const ac = abortByRequest.get(requestId);
    if (ac) {
      ac.abort();
      abortByRequest.delete(requestId);
    }
    return true;
  });

  ipcMain.handle("llm:stream", async (event, payload) => {
    const requestId = payload?.requestId;
    if (!requestId || typeof requestId !== "string") throw new Error("requestId is required");
    const parsed = validateLlmStreamBody(payload);
    if (!parsed.ok) throw new Error(parsed.error);
    const { canonicalModelId, messages, temperature, operation, keepHistory, meta } = parsed.value;

    // Record first: a call that cannot be recorded must not reach the provider.
    const db = getDb();
    if (!db) throw new Error("Database unavailable: the call cannot be recorded");
    const slot = streamSlots.tryAcquire("local");
    if (!slot.release) throw new Error("Too many LLM requests are running. Wait for one to finish.");

    const serverRequestId = randomUUID();
    const wc = event.sender;
    const keysMap = mergeKeys(getConfigCache());
    const ac = new AbortController();
    abortByRequest.set(requestId, ac);
    const deadline = createStreamDeadline({ parentSignal: ac.signal });
    const startedAt = Date.now();

    let accumulatedContent = "";
    let finished = false;
    const finish = (outcome) => {
      if (finished) return;
      finished = true;
      const durationMs = Date.now() - startedAt;
      try {
        finishLlmCall(db, serverRequestId, {
          ...outcome,
          durationMs,
          tps: outcome.usage ? tokensPerSecond(outcome.usage, durationMs) : null,
          outputText: accumulatedContent,
        });
      } catch (err) {
        console.error("[llm:stream] could not finalize call record:", err);
      }
    };

    const sendChunk = (text) => {
      const piece = streamTextChunkToString(text);
      if (!piece) return;
      accumulatedContent += piece;
      deadline.touch();
      if (!wc.isDestroyed()) {
        wc.send("llm:chunk", { requestId, text: piece });
      }
    };

    try {
      startLlmCall(db, {
        requestId: serverRequestId,
        userId: null,
        username: localUsername(),
        operation: recordedCallLabels(operation, meta).type,
        model: canonicalModelId,
        sourceLang: meta.sourceLang,
        targetLang: meta.targetLang,
        rewriteMode: meta.rewriteMode,
        transformPrompt: recordedCallLabels(operation, meta).transformPrompt,
        inputText: lastUserText(messages),
        keepHistory,
      });

      const { usage, aborted } = await streamCompletion(
        canonicalModelId,
        messages,
        {
          keysMap,
          temperature,
          signal: deadline.signal,
          deadline,
        },
        {
          onText: sendChunk,
        },
      );
      if (aborted) {
        finish({ status: CALL_STATUS.ABORTED });
      } else {
        finish({
          status: CALL_STATUS.OK,
          usage,
          costKnown: usage?.cost_known === true,
          generationId: null,
        });
      }
      if (!wc.isDestroyed()) {
        wc.send("llm:end", { requestId, usage: usage ?? null, content: accumulatedContent });
      }
      return { ok: true, usage: usage ?? null, content: accumulatedContent };
    } catch (err) {
      const msg = err?.message || String(err);
      if (deadline.expiredKind()) {
        finish({ status: CALL_STATUS.TIMEOUT, errorMessage: msg });
      } else if (ac.signal.aborted) {
        finish({ status: CALL_STATUS.ABORTED });
      } else {
        finish({ status: CALL_STATUS.ERROR, errorMessage: msg });
      }
      if (!wc.isDestroyed()) {
        wc.send("llm:error", { requestId, error: msg });
      }
      throw err;
    } finally {
      finish({ status: CALL_STATUS.ERROR, errorMessage: "Stream ended without a result" });
      deadline.dispose();
      slot.release();
      abortByRequest.delete(requestId);
    }
  });
}

module.exports = { registerLlmIpc };
