const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isSecretConfigKey,
  configuredFlagKey,
  isDerivedConfiguredKey,
  hasSecretValue,
  redactSecretsForClient,
} = require("./secretView.js");

const SENTINEL = "sk-SENTINEL-must-never-leave-the-process";

test("isSecretConfigKey recognises every provider key and nothing else", () => {
  assert.equal(isSecretConfigKey("openrouter_api_key"), true);
  assert.equal(isSecretConfigKey("custom_provider_api_key"), true);
  assert.equal(isSecretConfigKey("local_llm_base_url"), false);
  assert.equal(isSecretConfigKey("openrouter_api_key_configured"), false);
});

test("hasSecretValue treats blank and missing values as not configured", () => {
  assert.equal(hasSecretValue(undefined), false);
  assert.equal(hasSecretValue(null), false);
  assert.equal(hasSecretValue("   "), false);
  assert.equal(hasSecretValue(""), false);
  assert.equal(hasSecretValue("x"), true);
});

test("configuredFlagKey and isDerivedConfiguredKey agree", () => {
  assert.equal(configuredFlagKey("openai_api_key"), "openai_api_key_configured");
  assert.equal(isDerivedConfiguredKey("openai_api_key_configured"), true);
  assert.equal(isDerivedConfiguredKey("openai_api_key"), false);
});

test("redactSecretsForClient replaces every secret value with a configured flag", () => {
  const out = redactSecretsForClient({
    openrouter_api_key: SENTINEL,
    openai_api_key: "",
    custom_provider_api_key: `  ${SENTINEL}  `,
    local_llm_base_url: "http://localhost:1234",
    keep_execution_history: true,
  });
  assert.equal(JSON.stringify(out).includes(SENTINEL), false);
  assert.equal(out.openrouter_api_key, undefined);
  assert.equal(out.openrouter_api_key_configured, true);
  assert.equal(out.openai_api_key_configured, false);
  assert.equal(out.custom_provider_api_key_configured, true);
  assert.equal(out.local_llm_base_url, "http://localhost:1234");
  assert.equal(out.keep_execution_history, true);
});

test("redactSecretsForClient does not mutate its input", () => {
  const input = { openrouter_api_key: SENTINEL };
  redactSecretsForClient(input);
  assert.equal(input.openrouter_api_key, SENTINEL);
});

test("redactSecretsForClient tolerates a missing config", () => {
  assert.deepEqual(redactSecretsForClient(null), {});
});
