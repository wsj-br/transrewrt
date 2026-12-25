const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { applySecurityHeaders, HSTS_VALUE } = require("./securityHeaders");

function fakeRes() {
  return {
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
  };
}

describe("applySecurityHeaders", () => {
  it("sets baseline headers on every response", () => {
    const res = fakeRes();
    let nextCalled = false;
    applySecurityHeaders({ secure: false }, res, () => {
      nextCalled = true;
    });
    assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
    assert.equal(res.headers["X-Frame-Options"], "DENY");
    assert.equal(res.headers["Referrer-Policy"], "no-referrer");
    assert.equal(res.headers["Permissions-Policy"], "camera=(), microphone=(), geolocation=()");
    assert.equal(res.headers["Strict-Transport-Security"], undefined);
    assert.equal(nextCalled, true);
  });

  it("sets HSTS only when the request is already HTTPS", () => {
    const res = fakeRes();
    applySecurityHeaders({ secure: true }, res, () => {});
    assert.equal(res.headers["Strict-Transport-Security"], HSTS_VALUE);
  });
});
