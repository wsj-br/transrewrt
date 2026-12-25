/**
 * HTTP tests for /api/config. Runs the real router with an in-memory config store and fake user preferences.
 * The sentinel secret is seeded in every source (config, defaults, user preferences). It must never appear in a
 * response, and secret writes must follow the admin-only, keep-on-blank rules.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const createConfigRouter = require("./config.js");

const SENTINEL = "sk-SENTINEL-config-route-never-echo";
function makeStore(initial) {
  let config = { ...initial };
  const writes = [];
  return {
    get: () => config,
    writes,
    configFile: {
      DEFAULT_STATE: {},
      readConfig: () => ({ ...config }),
      writeConfig: (next) => {
        writes.push(next);
        config = { ...next };
        return true;
      },
    },
  };
}

function makeAppDb(prefs) {
  const data = { ...prefs };
  return {
    getUserPreferencesData: () => ({ ...data }),
    mergeUserPreferencesData: (_userId, patch) => {
      Object.assign(data, patch);
    },
    data,
  };
}

function buildApp({ store, appDb, defaultConfigPath }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const role = req.get("x-test-role");
    if (role === "admin" || role === "user") {
      req.authSession = { userId: `id-${role}`, username: role, role };
    }
    next();
  });
  app.use("/api/config", createConfigRouter(store.configFile, defaultConfigPath, appDb));
  return app;
}

async function withServer(app, fn) {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function call(base, method, path, { role, body } = {}) {
  const headers = {};
  if (role) headers["x-test-role"] = role;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}

function seededFixture() {
  const store = makeStore({
    openrouter_api_key: SENTINEL,
    custom_provider_name: "Acme",
    custom_provider_api_key: SENTINEL,
  });
  const appDb = makeAppDb({
    // A stale copy in user preferences must not leak or override the server flag.
    openai_api_key: SENTINEL,
    theme: "dark",
  });
  return { store, appDb };
}

test("GET never returns a secret value, to an admin or a user", async () => {
  for (const role of ["admin", "user"]) {
    const { store, appDb } = seededFixture();
    await withServer(buildApp({ store, appDb }), async (base) => {
      const res = await call(base, "GET", "/api/config", { role });
      assert.equal(res.status, 200);
      assert.equal(res.text.includes(SENTINEL), false, `role=${role}`);
      assert.equal(res.json.openrouter_api_key_configured, true);
      assert.equal(res.json.openai_api_key_configured, false);
      assert.equal(res.json.theme, "dark");
    });
  }
});

test("GET returns non-secret server values to admins only", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const admin = await call(base, "GET", "/api/config", { role: "admin" });
    assert.equal(admin.json.custom_provider_name, "Acme");
    const user = await call(base, "GET", "/api/config", { role: "user" });
    assert.equal(user.json.custom_provider_name, undefined);
  });
});

test("GET requires a signed-in session", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const res = await call(base, "GET", "/api/config");
    assert.equal(res.status, 401);
  });
});

test("POST keeps the stored secret when the snapshot carries it blank", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const res = await call(base, "POST", "/api/config", {
      role: "admin",
      body: {
        openrouter_api_key: "",
        openrouter_api_key_configured: false,
        theme: "light",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.text.includes(SENTINEL), false);
    assert.equal(store.get().openrouter_api_key, SENTINEL);
    assert.equal(appDb.data.theme, "light");
  });
});

test("POST drops derived _configured flags instead of storing them", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const res = await call(base, "POST", "/api/config", {
      role: "user",
      body: { theme: "light", openrouter_api_key_configured: true },
    });
    assert.equal(res.status, 200);
    assert.equal("openrouter_api_key_configured" in appDb.data, false);
    assert.equal(store.writes.length, 0);
  });
});

test("POST by a non-admin cannot set a secret", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const res = await call(base, "POST", "/api/config", {
      role: "user",
      body: { openai_api_key: "sk-attacker-value" },
    });
    assert.equal(res.status, 403);
    assert.equal(store.writes.length, 0);
    assert.equal(store.get().openrouter_api_key, SENTINEL);
  });
});

test("POST rejects a non-string secret value", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const res = await call(base, "POST", "/api/config", {
      role: "admin",
      body: { openai_api_key: { nested: true } },
    });
    assert.equal(res.status, 400);
    assert.equal(store.writes.length, 0);
  });
});

test("POST reports a persistence failure with CONFIG_PERSIST_FAILED", async () => {
  const { store, appDb } = seededFixture();
  store.configFile.writeConfig = () => false;
  await withServer(buildApp({ store, appDb }), async (base) => {
    const res = await call(base, "POST", "/api/config", {
      role: "admin",
      body: { custom_provider_name: "Other" },
    });
    assert.equal(res.status, 500);
    assert.equal(res.json.code, "CONFIG_PERSIST_FAILED");
  });
});

test("PUT /secrets/:key stores a secret for admins and echoes only the flag", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const res = await call(base, "PUT", "/api/config/secrets/openai_api_key", {
      role: "admin",
      body: { value: "  sk-new-openai  " },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { success: true, key: "openai_api_key", openai_api_key_configured: true });
    assert.equal(store.get().openai_api_key, "sk-new-openai");
  });
});

test("PUT /secrets/:key is refused for non-admins and leaves the store unchanged", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const res = await call(base, "PUT", "/api/config/secrets/openai_api_key", {
      role: "user",
      body: { value: "sk-attacker" },
    });
    assert.equal(res.status, 403);
    assert.equal(store.writes.length, 0);
  });
});

test("PUT /secrets/:key rejects blank values and unknown keys", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const blank = await call(base, "PUT", "/api/config/secrets/openai_api_key", {
      role: "admin",
      body: { value: "   " },
    });
    assert.equal(blank.status, 400);
    const unknown = await call(base, "PUT", "/api/config/secrets/theme", {
      role: "admin",
      body: { value: "x" },
    });
    assert.equal(unknown.status, 404);
    assert.equal(store.writes.length, 0);
  });
});

test("DELETE /secrets/:key clears a secret for admins only", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const denied = await call(base, "DELETE", "/api/config/secrets/openrouter_api_key", { role: "user" });
    assert.equal(denied.status, 403);
    assert.equal(store.get().openrouter_api_key, SENTINEL);

    const res = await call(base, "DELETE", "/api/config/secrets/openrouter_api_key", { role: "admin" });
    assert.equal(res.status, 200);
    assert.equal(res.text.includes(SENTINEL), false);
    assert.deepEqual(res.json, { success: true, key: "openrouter_api_key", openrouter_api_key_configured: false });
    assert.equal(store.get().openrouter_api_key, "");
  });
});

test("the sentinel appears in no response across every config endpoint", async () => {
  const { store, appDb } = seededFixture();
  await withServer(buildApp({ store, appDb }), async (base) => {
    const responses = [
      await call(base, "GET", "/api/config", { role: "admin" }),
      await call(base, "GET", "/api/config", { role: "user" }),
      await call(base, "POST", "/api/config", { role: "admin", body: { openrouter_api_key: SENTINEL } }),
      await call(base, "POST", "/api/config", { role: "admin", body: { theme: "light" } }),
      await call(base, "PUT", "/api/config/secrets/openai_api_key", { role: "admin", body: { value: "sk-other" } }),
      await call(base, "DELETE", "/api/config/secrets/openai_api_key", { role: "admin" }),
    ];
    for (const res of responses) {
      assert.equal(res.text.includes(SENTINEL), false, `${res.status}: ${res.text}`);
    }
  });
});
