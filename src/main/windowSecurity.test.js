const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  isAllowedExternalUrl,
  isAllowedRendererUrl,
  attachWebContentsSecurity,
} = require("./windowSecurity");

describe("isAllowedExternalUrl", () => {
  it("allows https URLs without credentials", () => {
    assert.equal(isAllowedExternalUrl("https://github.com/wsj-br/transrewrt"), true);
    assert.equal(isAllowedExternalUrl("https://wsj-br.github.io/transrewrt/docs/"), true);
  });

  it("rejects non-https schemes and URLs with userinfo", () => {
    assert.equal(isAllowedExternalUrl("http://example.com"), false);
    assert.equal(isAllowedExternalUrl("file:///etc/passwd"), false);
    assert.equal(isAllowedExternalUrl("javascript:alert(1)"), false);
    assert.equal(isAllowedExternalUrl("data:text/html,hi"), false);
    assert.equal(isAllowedExternalUrl("https://user:pass@example.com"), false);
    assert.equal(isAllowedExternalUrl(""), false);
    assert.equal(isAllowedExternalUrl("not a url"), false);
  });
});

describe("isAllowedRendererUrl", () => {
  it("allows the app protocol in production", () => {
    assert.equal(isAllowedRendererUrl("app://./dist/index.html"), true);
    assert.equal(isAllowedRendererUrl("https://evil.example"), false);
    assert.equal(isAllowedRendererUrl("http://localhost:4030"), false);
  });

  it("allows the webpack dev origin only in development", () => {
    assert.equal(isAllowedRendererUrl("http://localhost:4030", { isDev: true }), true);
    assert.equal(isAllowedRendererUrl("http://localhost:4030?window=settings", { isDev: true }), true);
    assert.equal(isAllowedRendererUrl("http://127.0.0.1:4030/", { isDev: true }), true);
    assert.equal(isAllowedRendererUrl("http://localhost:8080", { isDev: true }), false);
    assert.equal(isAllowedRendererUrl("http://evil.example:4030", { isDev: true }), false);
  });
});

describe("attachWebContentsSecurity", () => {
  it("denies window.open and opens approved https URLs externally", async () => {
    const opened = [];
    let openHandler;
    let navigateHandler;
    const contents = {
      setWindowOpenHandler(fn) {
        openHandler = fn;
      },
      on(name, fn) {
        if (name === "will-navigate") navigateHandler = fn;
      },
    };
    attachWebContentsSecurity(contents, { isDev: false, openExternal: (url) => opened.push(url) });
    assert.deepEqual(openHandler({ url: "https://example.com/docs" }), { action: "deny" });
    assert.deepEqual(openHandler({ url: "file:///tmp/x" }), { action: "deny" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(opened, ["https://example.com/docs"]);

    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    navigateHandler(event, "https://evil.example");
    assert.equal(event.prevented, true);
    const allowed = { prevented: false, preventDefault() { this.prevented = true; } };
    navigateHandler(allowed, "app://./dist/index.html");
    assert.equal(allowed.prevented, false);
  });
});
