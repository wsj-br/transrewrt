/**
 * Production session and listen configuration. Cookies are Secure in production, the default
 * listener is loopback, and an unsafe public HTTP session setup fails at startup.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function isProduction(env = process.env) {
  return env.NODE_ENV === "production";
}

/** Address the HTTP server binds to. Defaults to loopback so a local process is not world-reachable. */
function listenHost(env = process.env) {
  const raw = env.HOST || env.LISTEN_HOST;
  if (raw == null || String(raw).trim() === "") return "127.0.0.1";
  return String(raw).trim();
}

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || "").trim().toLowerCase());
}

/**
 * Express `trust proxy` setting.
 * Unset → null (do not trust X-Forwarded-* headers).
 * `true` / `1` → 1 hop. A hop count is required for Secure cookies behind a reverse proxy.
 * @returns {number|false|null}
 */
function parseTrustProxy(env = process.env) {
  const raw = env.TRUST_PROXY;
  if (raw == null || String(raw).trim() === "") return null;
  const s = String(raw).trim().toLowerCase();
  if (s === "true") return 1;
  if (s === "false") return false;
  const n = Number(s);
  if (Number.isInteger(n) && n >= 0) return n;
  throw new Error("TRUST_PROXY must be a hop count (for example 1), true, or false.");
}

/** Session cookies are Secure in production unless COOKIE_SECURE is an explicit false. */
function cookieSecure(env = process.env) {
  const raw = env.COOKIE_SECURE;
  if (raw != null && String(raw).trim() !== "") {
    const s = String(raw).trim().toLowerCase();
    if (s === "1" || s === "true") return true;
    if (s === "0" || s === "false") return false;
    throw new Error("COOKIE_SECURE must be true or false.");
  }
  return isProduction(env);
}

/**
 * Attribute suffix for the session cookie (Path, HttpOnly, SameSite, optional Secure and Max-Age).
 * @param {{ maxAge?: number, env?: NodeJS.ProcessEnv }} [options]
 */
function sessionCookieSuffix(options = {}) {
  const env = options.env || process.env;
  const parts = ["Path=/", "HttpOnly", "SameSite=Strict"];
  if (cookieSecure(env)) parts.push("Secure");
  if (options.maxAge != null) parts.push(`Max-Age=${options.maxAge}`);
  return parts.join("; ");
}

function sessionCookieHeader(value, options = {}) {
  return `transrewrt_session=${value}; ${sessionCookieSuffix(options)}`;
}

/**
 * Refuse to start when production would issue a stealable session cookie on a public HTTP listener.
 * Docker images bind 0.0.0.0 inside the container and must set TRUST_PROXY; Compose publishes the
 * port on loopback only.
 * @param {{ env?: NodeJS.ProcessEnv, host?: string, secure?: boolean, trustProxy?: number|false|null }} [options]
 */
function assertSafeProductionSession(options = {}) {
  const env = options.env || process.env;
  if (!isProduction(env)) return;
  const host = options.host !== undefined ? options.host : listenHost(env);
  const secure = options.secure !== undefined ? options.secure : cookieSecure(env);
  const trustProxy = options.trustProxy !== undefined ? options.trustProxy : parseTrustProxy(env);
  const loopback = isLoopbackHost(host);

  if (!secure && !loopback) {
    throw new Error(
      "Refusing to start: production session cookies would not be Secure while listening on a non-loopback address. Set COOKIE_SECURE=true and terminate TLS in front of the app, or bind HOST=127.0.0.1.",
    );
  }
  if (secure && !loopback && (trustProxy === null || trustProxy === false)) {
    throw new Error(
      "Refusing to start: production Secure cookies on a public listener require TRUST_PROXY (for example TRUST_PROXY=1) so the app knows it is behind HTTPS.",
    );
  }
}

module.exports = {
  isProduction,
  listenHost,
  isLoopbackHost,
  parseTrustProxy,
  cookieSecure,
  sessionCookieSuffix,
  sessionCookieHeader,
  assertSafeProductionSession,
};
