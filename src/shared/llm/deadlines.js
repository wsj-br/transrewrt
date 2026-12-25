/**
 * Explicit deadlines for upstream provider calls. No upstream call waits forever.
 *
 * Streams are bounded by three limits: time to response headers (which includes connecting), idle time
 * without a streamed chunk, and an overall cap. One-shot calls (model catalogs, provider checks, generation
 * lookups) use a single timeout through `fetchWithTimeout`.
 */

const DEFAULT_STREAM_DEADLINES = Object.freeze({
  headersMs: 30_000,
  idleMs: 60_000,
  overallMs: 10 * 60_000,
});

const PROVIDER_CHECK_TIMEOUT_MS = 15_000;
const CATALOG_TIMEOUT_MS = 20_000;
const GENERATION_LOOKUP_TIMEOUT_MS = 10_000;

/** Thrown into a stream when one of its deadlines fires. Maps to HTTP 504 in the routes. */
class DeadlineError extends Error {
  /** @param {"headers"|"idle"|"overall"} kind */
  constructor(kind) {
    super(`Provider deadline exceeded (${kind})`);
    this.name = "TimeoutError";
    this.kind = kind;
    this.status = 504;
  }
}

/**
 * fetch with a single timeout, combined with an optional caller signal.
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {number} timeoutMs
 * @returns {Promise<Response>}
 */
function fetchWithTimeout(url, init = {}, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(url, { ...init, signal });
}

/**
 * Deadlines for one streamed completion.
 *
 * - `headersMs`: the provider must answer with headers in time (covers connect and TLS).
 * - `idleMs`: the stream must produce a chunk in time; call `touch()` for every chunk.
 * - `overallMs`: a hard cap on the whole call.
 * - `parentSignal`: a client disconnect or user abort. This is not a deadline, so `expiredKind()` stays null.
 *
 * Pass `deadline.fetch` as the provider's fetch implementation and `deadline.signal` as the abort signal.
 *
 * @param {{ parentSignal?: AbortSignal|null, headersMs?: number, idleMs?: number, overallMs?: number }} [options]
 */
function createStreamDeadline(options = {}) {
  const {
    parentSignal = null,
    headersMs = DEFAULT_STREAM_DEADLINES.headersMs,
    idleMs = DEFAULT_STREAM_DEADLINES.idleMs,
    overallMs = DEFAULT_STREAM_DEADLINES.overallMs,
  } = options;

  const controller = new AbortController();
  /** @type {"headers"|"idle"|"overall"|null} */
  let expired = null;
  let headersTimer = null;
  let idleTimer = null;

  const expire = (kind) => {
    if (controller.signal.aborted) return;
    expired = kind;
    controller.abort(new DeadlineError(kind));
  };

  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  const overallTimer = setTimeout(() => expire("overall"), overallMs);
  headersTimer = setTimeout(() => expire("headers"), headersMs);

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => expire("idle"), idleMs);
  };

  const clearTimers = () => {
    clearTimeout(overallTimer);
    if (headersTimer) clearTimeout(headersTimer);
    if (idleTimer) clearTimeout(idleTimer);
    headersTimer = null;
    idleTimer = null;
  };

  return {
    signal: controller.signal,

    /** fetch wrapper for the provider client. Stops the headers timer once the response arrives. */
    fetch: async (input, init = {}) => {
      const response = await fetch(input, { ...init, signal: controller.signal });
      if (headersTimer) clearTimeout(headersTimer);
      headersTimer = null;
      armIdle();
      return response;
    },

    /** Reset the idle timer. Call for every streamed chunk. */
    touch() {
      if (!controller.signal.aborted) armIdle();
    },

    /** The deadline kind that fired, or null when no deadline fired. */
    expiredKind() {
      return expired;
    },

    /** A DeadlineError for the fired deadline, or null. */
    expiredError() {
      return expired ? new DeadlineError(expired) : null;
    },

    /** Clear every timer and detach from the parent signal. Call once the call has finished. */
    dispose() {
      clearTimers();
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

module.exports = {
  DEFAULT_STREAM_DEADLINES,
  PROVIDER_CHECK_TIMEOUT_MS,
  CATALOG_TIMEOUT_MS,
  GENERATION_LOOKUP_TIMEOUT_MS,
  DeadlineError,
  fetchWithTimeout,
  createStreamDeadline,
};
