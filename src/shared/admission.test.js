const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createRateLimiter, createConcurrencyLimiter } = require("./admission");

function fakeRes() {
  return {
    headers: {},
    statusCode: 200,
    body: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

describe("createRateLimiter", () => {
  it("allows up to max requests per window, then refuses with Retry-After", () => {
    let t = 1_000_000;
    const limit = createRateLimiter({ windowMs: 60_000, max: 2, keyFn: () => "u1", now: () => t });
    let passed = 0;
    for (let i = 0; i < 3; i += 1) {
      const res = fakeRes();
      limit({}, res, () => {
        passed += 1;
      });
      if (i === 2) {
        assert.equal(res.statusCode, 429);
        assert.equal(res.headers["Retry-After"], "60");
        assert.equal(res.body.retryAfterSeconds, 60);
      }
    }
    assert.equal(passed, 2);
  });

  it("counts a key independently of other keys", () => {
    const limit = createRateLimiter({ windowMs: 60_000, max: 1, keyFn: (req) => req.key, now: () => 0 });
    let passed = 0;
    limit({ key: "a" }, fakeRes(), () => (passed += 1));
    limit({ key: "b" }, fakeRes(), () => (passed += 1));
    limit({ key: "a" }, fakeRes(), () => (passed += 1));
    assert.equal(passed, 2);
  });

  it("opens a fresh window after the window elapses", () => {
    let t = 0;
    const limit = createRateLimiter({ windowMs: 1_000, max: 1, keyFn: () => "k", now: () => t });
    let passed = 0;
    limit({}, fakeRes(), () => (passed += 1));
    const blocked = fakeRes();
    limit({}, blocked, () => (passed += 1));
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers["Retry-After"], "1");
    t = 1_000;
    limit({}, fakeRes(), () => (passed += 1));
    assert.equal(passed, 2);
  });

  it("lets requests with no key through without counting them", () => {
    const limit = createRateLimiter({ windowMs: 60_000, max: 0, keyFn: () => null });
    let passed = 0;
    limit({}, fakeRes(), () => (passed += 1));
    assert.equal(passed, 1);
  });
});

describe("createConcurrencyLimiter", () => {
  it("caps each key at maxPerKey and reports the reason", () => {
    const limiter = createConcurrencyLimiter({ maxTotal: 10, maxPerKey: 2 });
    assert.ok(limiter.tryAcquire("alice").release);
    assert.ok(limiter.tryAcquire("alice").release);
    const third = limiter.tryAcquire("alice");
    assert.equal(third.release, null);
    assert.equal(third.reason, "key");
    assert.ok(limiter.tryAcquire("bob").release, "another user is unaffected");
  });

  it("caps the total across keys and reports the reason", () => {
    const limiter = createConcurrencyLimiter({ maxTotal: 2, maxPerKey: 5 });
    assert.ok(limiter.tryAcquire("a").release);
    assert.ok(limiter.tryAcquire("b").release);
    const refused = limiter.tryAcquire("c");
    assert.equal(refused.release, null);
    assert.equal(refused.reason, "total");
  });

  it("frees a slot on release, and release is idempotent", () => {
    const limiter = createConcurrencyLimiter({ maxTotal: 1, maxPerKey: 1 });
    const first = limiter.tryAcquire("a");
    assert.equal(limiter.activeTotal(), 1);
    assert.equal(limiter.activeFor("a"), 1);
    first.release();
    first.release();
    assert.equal(limiter.activeTotal(), 0);
    assert.equal(limiter.activeFor("a"), 0);
    assert.ok(limiter.tryAcquire("a").release);
  });
});
