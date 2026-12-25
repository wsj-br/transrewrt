const test = require("node:test");
const assert = require("node:assert/strict");
const {
  pickServerGlobalEntries,
  pickServerGlobalValues,
  pickUserPreferenceEntries,
} = require("./webConfigKeys.js");

const SENTINEL = "sk-SENTINEL-web-config-key";

const globalConfig = {
  openrouter_api_key: SENTINEL,
  openai_api_key: "",
  custom_provider_api_key: SENTINEL,
  custom_provider_name: "Acme",
  custom_provider_url: "https://llm.example.test",
  local_llm_base_url: "http://localhost:1234",
};

test("pickServerGlobalEntries never returns a secret value, for admin or user", () => {
  for (const isAdmin of [true, false]) {
    const out = pickServerGlobalEntries(globalConfig, isAdmin, {});
    assert.equal(JSON.stringify(out).includes(SENTINEL), false, `admin=${isAdmin}`);
    assert.equal(out.openrouter_api_key, undefined);
    assert.equal(out.custom_provider_api_key, undefined);
    assert.equal(out.openrouter_api_key_configured, true);
    assert.equal(out.custom_provider_api_key_configured, true);
    assert.equal(out.openai_api_key_configured, false);
  }
});

test("pickServerGlobalEntries returns non-secret server values to admins only", () => {
  const admin = pickServerGlobalEntries(globalConfig, true, {});
  assert.equal(admin.custom_provider_name, "Acme");
  assert.equal(admin.local_llm_base_url, "http://localhost:1234");

  const user = pickServerGlobalEntries(globalConfig, false, {});
  assert.equal(user.custom_provider_name, undefined);
  assert.equal(user.local_llm_base_url, undefined);
});

test("pickServerGlobalEntries reports a key as configured when only the environment provides it", () => {
  const out = pickServerGlobalEntries({}, false, { GROQ_API_KEY: "gsk-env-only" });
  assert.equal(out.groq_api_key_configured, true);
  assert.equal(JSON.stringify(out).includes("gsk-env-only"), false);
});

test("pickServerGlobalValues returns raw values for restore, including secrets", () => {
  const out = pickServerGlobalValues(globalConfig);
  assert.equal(out.openrouter_api_key, SENTINEL);
  assert.equal(out.openrouter_api_key_configured, undefined);
});

test("pickUserPreferenceEntries drops derived configured flags and server-global keys", () => {
  const out = pickUserPreferenceEntries({
    openrouter_api_key_configured: true,
    openrouter_api_key: SENTINEL,
    theme: "dark",
    web_session: "abc",
  });
  assert.deepEqual(out, { theme: "dark" });
});
