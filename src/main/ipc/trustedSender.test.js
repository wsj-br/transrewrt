const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isTrustedSender, assertTrustedSender, installIpcSenderGuard } = require("./trustedSender");

function eventWithUrl(url) {
  return { senderFrame: { url } };
}

describe("isTrustedSender", () => {
  it("accepts the app protocol", () => {
    assert.equal(isTrustedSender(eventWithUrl("app://./dist/index.html")), true);
  });

  it("accepts the webpack dev origin only in development", () => {
    assert.equal(isTrustedSender(eventWithUrl("http://localhost:4030/"), { isDev: true }), true);
    assert.equal(isTrustedSender(eventWithUrl("http://localhost:4030/"), { isDev: false }), false);
    assert.equal(isTrustedSender(eventWithUrl("https://evil.example/"), { isDev: true }), false);
  });

  it("rejects a missing or empty sender URL", () => {
    assert.equal(isTrustedSender({}), false);
    assert.equal(isTrustedSender(eventWithUrl("")), false);
  });
});

describe("installIpcSenderGuard", () => {
  it("runs the handler only for a trusted sender", async () => {
    const handlers = new Map();
    const ipcMain = {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
      on() {},
    };
    installIpcSenderGuard(ipcMain, () => false);
    ipcMain.handle("ping", () => "pong");
    const wrapped = handlers.get("ping");
    assert.throws(() => wrapped(eventWithUrl("https://evil.example")), /Untrusted IPC sender/);
    assert.equal(wrapped(eventWithUrl("app://./dist/index.html")), "pong");
  });

  it("swallows untrusted ipcMain.on sendSync instead of throwing", () => {
    const listeners = new Map();
    const ipcMain = {
      handle() {},
      on(channel, fn) {
        listeners.set(channel, fn);
      },
    };
    installIpcSenderGuard(ipcMain, () => false);
    ipcMain.on("theme:systemPrefersDark", (event) => {
      event.returnValue = true;
    });
    const event = { ...eventWithUrl("https://evil.example"), returnValue: undefined };
    listeners.get("theme:systemPrefersDark")(event);
    assert.equal(event.returnValue, false);
  });
});

describe("assertTrustedSender", () => {
  it("throws for an untrusted frame", () => {
    assert.throws(() => assertTrustedSender(eventWithUrl("file:///tmp")), /Untrusted IPC sender/);
  });
});
