const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  isProduction,
  listenHost,
  isLoopbackHost,
  parseTrustProxy,
  cookieSecure,
  sessionCookieHeader,
  assertSafeProductionSession,
} = require("./sessionConfig");

describe("listenHost", () => {
  it("defaults to loopback when HOST is unset", () => {
    assert.equal(listenHost({}), "127.0.0.1");
  });

  it("uses HOST, then LISTEN_HOST", () => {
    assert.equal(listenHost({ HOST: "0.0.0.0" }), "0.0.0.0");
    assert.equal(listenHost({ LISTEN_HOST: "::1" }), "::1");
    assert.equal(listenHost({ HOST: " 0.0.0.0 ", LISTEN_HOST: "ignored" }), "0.0.0.0");
  });
});

describe("parseTrustProxy", () => {
  it("is unset when the variable is missing", () => {
    assert.equal(parseTrustProxy({}), null);
    assert.equal(parseTrustProxy({ TRUST_PROXY: "  " }), null);
  });

  it("maps true/false and hop counts", () => {
    assert.equal(parseTrustProxy({ TRUST_PROXY: "true" }), 1);
    assert.equal(parseTrustProxy({ TRUST_PROXY: "false" }), false);
    assert.equal(parseTrustProxy({ TRUST_PROXY: "1" }), 1);
    assert.equal(parseTrustProxy({ TRUST_PROXY: "2" }), 2);
    assert.equal(parseTrustProxy({ TRUST_PROXY: "0" }), 0);
  });

  it("rejects an invalid value", () => {
    assert.throws(() => parseTrustProxy({ TRUST_PROXY: "all" }), /hop count/);
  });
});

describe("cookieSecure", () => {
  it("is true in production and false otherwise, unless overridden", () => {
    assert.equal(cookieSecure({ NODE_ENV: "production" }), true);
    assert.equal(cookieSecure({ NODE_ENV: "development" }), false);
    assert.equal(cookieSecure({ NODE_ENV: "production", COOKIE_SECURE: "false" }), false);
    assert.equal(cookieSecure({ NODE_ENV: "development", COOKIE_SECURE: "true" }), true);
  });
});

describe("sessionCookieHeader", () => {
  it("always includes HttpOnly and SameSite=Strict, and Secure in production", () => {
    const prod = sessionCookieHeader("abc", { maxAge: 60, env: { NODE_ENV: "production" } });
    assert.match(prod, /^transrewrt_session=abc;/);
    assert.match(prod, /HttpOnly/);
    assert.match(prod, /SameSite=Strict/);
    assert.match(prod, /Secure/);
    assert.match(prod, /Max-Age=60/);
    const dev = sessionCookieHeader("abc", { maxAge: 60, env: { NODE_ENV: "development" } });
    assert.equal(dev.includes("Secure"), false);
  });
});

describe("assertSafeProductionSession", () => {
  it("allows development regardless of host", () => {
    assert.doesNotThrow(() =>
      assertSafeProductionSession({ env: { NODE_ENV: "development" }, host: "0.0.0.0", secure: false, trustProxy: null }),
    );
  });

  it("allows production on loopback without a trusted proxy", () => {
    assert.doesNotThrow(() =>
      assertSafeProductionSession({
        env: { NODE_ENV: "production" },
        host: "127.0.0.1",
        secure: true,
        trustProxy: null,
      }),
    );
  });

  it("allows production on 0.0.0.0 with Secure cookies and TRUST_PROXY", () => {
    assert.doesNotThrow(() =>
      assertSafeProductionSession({
        env: { NODE_ENV: "production" },
        host: "0.0.0.0",
        secure: true,
        trustProxy: 1,
      }),
    );
  });

  it("refuses production cookies that are not Secure on a public listener", () => {
    assert.throws(
      () =>
        assertSafeProductionSession({
          env: { NODE_ENV: "production" },
          host: "0.0.0.0",
          secure: false,
          trustProxy: 1,
        }),
      /would not be Secure/,
    );
  });

  it("refuses production Secure cookies on a public listener without TRUST_PROXY", () => {
    assert.throws(
      () =>
        assertSafeProductionSession({
          env: { NODE_ENV: "production" },
          host: "0.0.0.0",
          secure: true,
          trustProxy: null,
        }),
      /TRUST_PROXY/,
    );
  });
});

describe("isProduction / isLoopbackHost", () => {
  it("recognises production and loopback hosts", () => {
    assert.equal(isProduction({ NODE_ENV: "production" }), true);
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
  });
});
