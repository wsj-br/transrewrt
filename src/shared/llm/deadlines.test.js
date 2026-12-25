const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { DeadlineError, createStreamDeadline, fetchWithTimeout } = require("./deadlines");

/** Local server that either never answers, or sends headers and then stalls the body. */
function startServer(mode) {
  const server = http.createServer((req, res) => {
    if (mode === "silent") return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(done);
          }),
      });
    });
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("fetchWithTimeout", () => {
  it("aborts a request that gets no answer within the timeout", async () => {
    const srv = await startServer("silent");
    try {
      await assert.rejects(fetchWithTimeout(srv.url, {}, 50), (err) => err.name === "TimeoutError" || err.name === "AbortError");
    } finally {
      await srv.close();
    }
  });

  it("still honours a caller abort signal", async () => {
    const srv = await startServer("silent");
    const caller = new AbortController();
    try {
      const pending = fetchWithTimeout(srv.url, { signal: caller.signal }, 10_000);
      setTimeout(() => caller.abort(), 20);
      await assert.rejects(pending, (err) => err.name === "AbortError");
    } finally {
      await srv.close();
    }
  });
});

describe("createStreamDeadline", () => {
  it("fires the headers deadline when the provider never answers", async () => {
    const srv = await startServer("silent");
    const deadline = createStreamDeadline({ headersMs: 30, idleMs: 60_000, overallMs: 60_000 });
    try {
      await assert.rejects(deadline.fetch(srv.url));
      assert.equal(deadline.expiredKind(), "headers");
      assert.ok(deadline.expiredError() instanceof DeadlineError);
      assert.equal(deadline.expiredError().status, 504);
    } finally {
      deadline.dispose();
      await srv.close();
    }
  });

  it("fires the idle deadline when headers arrive but no chunk follows", async () => {
    const srv = await startServer("stall-body");
    const deadline = createStreamDeadline({ headersMs: 60_000, idleMs: 30, overallMs: 60_000 });
    try {
      await deadline.fetch(srv.url);
      await wait(80);
      assert.equal(deadline.expiredKind(), "idle");
      assert.equal(deadline.signal.aborted, true);
    } finally {
      deadline.dispose();
      await srv.close();
    }
  });

  it("keeps a stream alive while chunks are touched inside the idle window", async () => {
    const deadline = createStreamDeadline({ headersMs: 60_000, idleMs: 40, overallMs: 60_000 });
    try {
      const srv = await startServer("stall-body");
      await deadline.fetch(srv.url);
      for (let i = 0; i < 8; i += 1) {
        deadline.touch();
        await wait(10);
      }
      assert.equal(deadline.expiredKind(), null);
      await srv.close();
    } finally {
      deadline.dispose();
    }
  });

  it("fires the overall deadline even while chunks keep arriving", async () => {
    const deadline = createStreamDeadline({ headersMs: 60_000, idleMs: 60_000, overallMs: 60 });
    const srv = await startServer("stall-body");
    try {
      await deadline.fetch(srv.url);
      const ticker = setInterval(() => deadline.touch(), 5);
      await wait(120);
      clearInterval(ticker);
      assert.equal(deadline.expiredKind(), "overall");
    } finally {
      deadline.dispose();
      await srv.close();
    }
  });

  it("treats a parent abort as an abort, not a deadline", () => {
    const parent = new AbortController();
    const deadline = createStreamDeadline({ parentSignal: parent.signal, overallMs: 60_000 });
    try {
      parent.abort(new Error("client went away"));
      assert.equal(deadline.signal.aborted, true);
      assert.equal(deadline.expiredKind(), null);
    } finally {
      deadline.dispose();
    }
  });

  it("clears every timer on dispose so nothing fires afterwards", async () => {
    const deadline = createStreamDeadline({ headersMs: 20, idleMs: 20, overallMs: 20 });
    deadline.dispose();
    await wait(60);
    assert.equal(deadline.expiredKind(), null);
    assert.equal(deadline.signal.aborted, false);
  });
});
