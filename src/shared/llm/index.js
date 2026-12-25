/**
 * Node-only LLM layer: Vercel AI SDK (`ai`) + `@ai-sdk/openai-compatible` transport.
 * Every provider is reached over its OpenAI-compatible endpoint via a pre-configured base URL.
 * Used by Electron main and the web Express server.
 */

const { streamText } = require("ai");
const { createOpenAICompatible } = require("@ai-sdk/openai-compatible");

const { OPENROUTER_PROVIDER } = require("../openRouterProviderRouting");
const {
  extractApiErrorMessage,
  isOpenRouterKeyAuthFailureMessage,
  normalizeOpenRouterKeyErrorMessage,
} = require("../apiErrorMessage.js");
const { stripRedundantModelsPathSegment } = require("../presetModelIdUtils.js");
const modelsDevPricing = require("./modelsDevPricing");
const {
  PROVIDER_CHECK_TIMEOUT_MS,
  CATALOG_TIMEOUT_MS,
  GENERATION_LOOKUP_TIMEOUT_MS,
  fetchWithTimeout,
} = require("./deadlines");
const {
  resolveOpenRouterCost,
  hasStreamCost,
  lookupGenerationWithRetry,
} = require("./costResolution");
const {
  isChatCatalogModel,
  collapseAliasedModelRows,
} = require("./collapseAliasedModels");

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

/** OpenRouter attribution headers (also used for the public /models + /generation calls). */
const ATTRIBUTION_REFERER = "https://github.com/wsj-br/transrewrt";
const ATTRIBUTION_TITLE = "Transrewrt";

/** Anthropic native `GET /models` needs `x-api-key` + this version header instead of a Bearer token. */
const ANTHROPIC_VERSION = "2023-06-01";

/** Provider id used for OpenRouter-specific behaviour (routing field, exact cost, attribution). */
const OPENROUTER_PROVIDER_KEY = "openrouter";

/** Provider id used to surface xAI billed `cost_in_usd_ticks` through AI SDK metadata. */
const XAI_PROVIDER_KEY = "xai";

/** @type {string[]} ordered provider engine ids (canonical model id prefix). */
const ENGINE_IDS = [
  "openrouter",
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "groq",
  "mistralai",
  "local",
  "xai",
  "custom",
  "cerebras",
  "nvidia",
  "alibaba",
  "apifun",
];

/**
 * Built-in OpenAI-compatible base URLs per engine. `local` and `custom` are resolved at runtime
 * from config (`local_llm_base_url` / `custom_provider_url`), so they are not listed here.
 */
const PROVIDER_PRESETS = {
  openrouter: { baseUrl: "https://openrouter.ai/api/v1" },
  openai: { baseUrl: "https://api.openai.com/v1" },
  anthropic: { baseUrl: "https://api.anthropic.com/v1" },
  google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  deepseek: { baseUrl: "https://api.deepseek.com" },
  groq: { baseUrl: "https://api.groq.com/openai/v1" },
  mistralai: { baseUrl: "https://api.mistral.ai/v1" },
  xai: { baseUrl: "https://api.x.ai/v1" },
  cerebras: { baseUrl: "https://api.cerebras.ai/v1" },
  nvidia: { baseUrl: "https://integrate.api.nvidia.com/v1" },
  alibaba: { baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" },
  apifun: { baseUrl: "https://api.apikey.fun/v1" },
};

const CONFIG_KEY_BY_ENGINE = {
  openrouter: "openrouter_api_key",
  openai: "openai_api_key",
  anthropic: "anthropic_api_key",
  google: "google_api_key",
  deepseek: "deepseek_api_key",
  groq: "groq_api_key",
  mistralai: "mistralai_api_key",
  local: "local_llm_base_url",
  xai: "xai_api_key",
  custom: "custom_provider_api_key",
  cerebras: "cerebras_api_key",
  nvidia: "nvidia_api_key",
  alibaba: "alibaba_api_key",
  apifun: "apifun_api_key",
};

/** Extra config/env keys for the custom OpenAI-compatible provider (name + URL). */
const CUSTOM_CONFIG_KEYS = {
  name: "custom_provider_name",
  url: "custom_provider_url",
  apiKey: "custom_provider_api_key",
};

const CUSTOM_ENV_KEYS = {
  name: "CUSTOM_PROVIDER_NAME",
  url: "CUSTOM_PROVIDER_URL",
  apiKey: "CUSTOM_PROVIDER_API_KEY",
};

/** Config keys stored encrypted on disk (Electron). */
const ENCRYPTED_CONFIG_KEYS = ENGINE_IDS.filter(
  (e) => e !== "local" && e !== "custom",
)
  .map((e) => CONFIG_KEY_BY_ENGINE[e])
  .concat([CUSTOM_CONFIG_KEYS.apiKey]);

const ENV_KEY_BY_ENGINE = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  google: "GOOGLE_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  groq: "GROQ_API_KEY",
  mistralai: "MISTRAL_API_KEY",
  local: "LOCAL_LLM_URL",
  xai: "XAI_API_KEY",
  custom: "CUSTOM_PROVIDER_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  alibaba: "ALIBABA_API_KEY",
  apifun: "APIFUN_API_KEY",
};

/** In-memory catalog: engine -> Array<{ id, name, pricing? }> (from last getAllModels). */
const catalogByEngine = {};

const FREE_INNER_ID = "openrouter/free";

/**
 * @param {Record<string, string>} [keysMap]
 * @returns {string}
 */
function customProviderPrefix(keysMap) {
  if (!keysMap) return "";
  return (keysMap[CUSTOM_CONFIG_KEYS.name] || "").trim();
}

/**
 * @param {string} canonicalId
 * @param {Record<string, string>} [keysMap]
 * @returns {{ engine: string, innerModelId: string }}
 */
function resolveEngine(canonicalId, keysMap) {
  const id = String(canonicalId || "").trim();
  if (!id) throw new Error("Model id is required");
  if (id.startsWith("openrouter/")) {
    const inner = stripRedundantModelsPathSegment(id.slice("openrouter/".length));
    if (!inner) throw new Error("Invalid OpenRouter model id");
    return { engine: "openrouter", innerModelId: inner };
  }
  const slash = id.indexOf("/");
  if (slash === -1) {
    throw new Error(
      `Model id must be namespaced (e.g. openai/gpt-4o or openrouter/${FREE_INNER_ID}): ${id}`,
    );
  }
  const engine = id.slice(0, slash);
  const innerModelId = stripRedundantModelsPathSegment(id.slice(slash + 1));
  if (engine === "custom") {
    if (!innerModelId) throw new Error("Invalid model id");
    return { engine: "custom", innerModelId };
  }
  const customPrefix = customProviderPrefix(keysMap);
  if (customPrefix && engine === customPrefix) {
    if (!innerModelId) throw new Error("Invalid model id");
    return { engine: "custom", innerModelId };
  }
  if (!ENGINE_IDS.includes(engine)) {
    throw new Error(`Unknown provider engine "${engine}" in model id`);
  }
  if (!innerModelId) throw new Error("Invalid model id");
  return { engine, innerModelId };
}

/**
 * Read a provider env var: missing or whitespace-only values are treated as unset ("").
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} key
 * @returns {string}
 */
function readEnvNonBlank(env, key) {
  if (!env || key == null) return "";
  const raw = env[key];
  if (raw == null) return "";
  const s = String(raw).trim();
  return s === "" ? "" : s;
}

/**
 * Build provider key map from plain config + process.env (config wins).
 * @param {Record<string, string|undefined>} config
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Record<string, string>}
 */
function mergeKeys(config, env = process.env) {
  const out = {};
  for (const engine of ENGINE_IDS) {
    const ck = CONFIG_KEY_BY_ENGINE[engine];
    const ek = ENV_KEY_BY_ENGINE[engine];
    const fromEnv = readEnvNonBlank(env, ek);
    const fromCfg =
      config && config[ck] != null ? String(config[ck]).trim() : "";
    out[ck] = fromCfg || fromEnv;
  }
  for (const field of ["name", "url"]) {
    const ck = CUSTOM_CONFIG_KEYS[field];
    const ek = CUSTOM_ENV_KEYS[field];
    const fromEnv = readEnvNonBlank(env, ek);
    const fromCfg =
      config && config[ck] != null ? String(config[ck]).trim() : "";
    out[ck] = fromCfg || fromEnv;
  }
  return out;
}

const PROVIDER_LABELS = {
  openrouter: "OpenRouter",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  deepseek: "DeepSeek",
  groq: "Groq",
  mistralai: "Mistral",
  local: "Local LLM",
  xai: "xAI",
  custom: "Custom provider",
  cerebras: "Cerebras",
  nvidia: "NVIDIA",
  alibaba: "Alibaba Cloud",
  apifun: "apikey.fun",
};

/**
 * @param {string} provider
 * @param {Record<string, string>} [keysMap]
 */
function providerDisplayName(provider, keysMap) {
  if (provider === "custom" && keysMap) {
    const name = (keysMap[CUSTOM_CONFIG_KEYS.name] || "").trim();
    if (name) return name;
  }
  return PROVIDER_LABELS[provider] || provider;
}

/**
 * English strings used as i18n keys for {@link testProviderAuth} success (renderer calls `t(key)`).
 */
const PROVIDER_TEST_SUCCESS_I18N = {
  localOk: "Local LLM configuration is working.",
  credentialsOk: "{{provider}} credentials are valid.",
};

/**
 * @param {string} provider
 * @param {string} value
 * @param {{ baseURL?: string, displayName?: string, apiKey?: string }} [extras]
 */
function buildProviderTestRequest(provider, value, extras = {}) {
  const normalized = String(value || "").trim();
  if (provider === "local") {
    const baseURL = normalized || "http://localhost:11434/v1";
    const sanitizedBase = baseURL.replace(/\/+$/, "");
    return {
      url: `${sanitizedBase}/models`,
      options: { method: "GET" },
    };
  }
  if (provider === "custom") {
    const displayName = String(extras.displayName || "").trim();
    const baseURL = String(extras.baseURL || "").trim().replace(/\/+$/, "");
    const apiKey = String(extras.apiKey || normalized || "").trim();
    if (!displayName || !baseURL || !apiKey) {
      return {
        missingMessage: "Custom provider name, URL, and API key are all required.",
      };
    }
    return {
      url: `${baseURL}/models`,
      options: {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
      },
      displayName,
    };
  }
  if (!normalized) {
    return { missingMessage: `${providerDisplayName(provider)} API key is required` };
  }
  switch (provider) {
    case "openrouter":
      return {
        url: `${OPENROUTER_BASE}/key`,
        options: {
          method: "GET",
          headers: {
            Authorization: `Bearer ${normalized}`,
            "HTTP-Referer": ATTRIBUTION_REFERER,
            "X-Title": ATTRIBUTION_TITLE,
          },
        },
      };
    case "anthropic":
      return {
        url: `${PROVIDER_PRESETS.anthropic.baseUrl}/models`,
        options: {
          method: "GET",
          headers: {
            "x-api-key": normalized,
            "anthropic-version": ANTHROPIC_VERSION,
          },
        },
      };
    case "google":
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(normalized)}`,
        options: { method: "GET" },
      };
    case "openai":
    case "deepseek":
    case "groq":
    case "mistralai":
    case "xai":
    case "cerebras":
    case "nvidia":
    case "alibaba":
    case "apifun": {
      const baseURL = PROVIDER_PRESETS[provider]?.baseUrl;
      if (!baseURL) {
        return { missingMessage: `Unsupported provider "${provider}"` };
      }
      return {
        url: `${baseURL}/models`,
        options: { method: "GET", headers: { Authorization: `Bearer ${normalized}` } },
      };
    }
    default:
      return { missingMessage: `Unsupported provider "${provider}"` };
  }
}

/**
 * @param {string} provider
 * @param {string} value
 * @param {{ baseURL?: string, displayName?: string, apiKey?: string, keysMap?: Record<string, string> }} [extras]
 * @returns {Promise<{ provider: string, ok: boolean, message: string, successI18n?: { key: string, params?: Record<string, string> } }>}
 */
async function testProviderAuth(provider, value, extras = {}) {
  const normalizedProvider = String(provider || "").trim();
  if (!ENGINE_IDS.includes(normalizedProvider)) {
    return {
      provider: normalizedProvider,
      ok: false,
      message: `Unsupported provider "${normalizedProvider}"`,
    };
  }

  const req = buildProviderTestRequest(normalizedProvider, value, extras);
  if (req.missingMessage) {
    return { provider: normalizedProvider, ok: false, message: req.missingMessage };
  }

  const displayName =
    req.displayName ||
    providerDisplayName(normalizedProvider, extras.keysMap);

  try {
    const response = await fetchWithTimeout(req.url, req.options, PROVIDER_CHECK_TIMEOUT_MS);
    if (response.ok) {
      const successI18n =
        normalizedProvider === "local"
          ? { key: PROVIDER_TEST_SUCCESS_I18N.localOk }
          : {
              key: PROVIDER_TEST_SUCCESS_I18N.credentialsOk,
              params: { provider: displayName },
            };
      const successMessage =
        normalizedProvider === "local"
          ? PROVIDER_TEST_SUCCESS_I18N.localOk
          : `${displayName} credentials are valid.`;
      return {
        provider: normalizedProvider,
        ok: true,
        message: successMessage,
        successI18n,
      };
    }
    const body = await response.text().catch(() => "");
    let detail = `HTTP ${response.status}`;
    try {
      const parsed = body ? JSON.parse(body) : {};
      detail = extractApiErrorMessage(parsed, detail);
    } catch {
      if (body) detail = body.slice(0, 220);
    }
    if (normalizedProvider === "openrouter" && isOpenRouterKeyAuthFailureMessage(detail)) {
      return {
        provider: normalizedProvider,
        ok: false,
        message: normalizeOpenRouterKeyErrorMessage(detail),
      };
    }
    return {
      provider: normalizedProvider,
      ok: false,
      message: `${displayName} authentication failed: ${detail}`,
    };
  } catch (error) {
    return {
      provider: normalizedProvider,
      ok: false,
      message: `${displayName} test request failed: ${error.message}`,
    };
  }
}

/**
 * Which LLM-related env vars are non-empty (trimmed). Names match mergeKeys() / Docker docs.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
function listLlmEnvVarsPresent(env = process.env) {
  const names = [];
  for (const engine of ENGINE_IDS) {
    const ek = ENV_KEY_BY_ENGINE[engine];
    if (engine === "custom") {
      const allCustom = ["name", "url", "apiKey"].every((field) =>
        readEnvNonBlank(env, CUSTOM_ENV_KEYS[field]),
      );
      if (allCustom) {
        names.push(CUSTOM_ENV_KEYS.name);
        names.push(CUSTOM_ENV_KEYS.url);
        names.push(CUSTOM_ENV_KEYS.apiKey);
      }
      continue;
    }
    if (readEnvNonBlank(env, ek)) names.push(ek);
  }
  return names;
}

/**
 * Resolve the OpenAI-compatible base URL for an engine (preset, or runtime config for local/custom).
 * @param {string} engine
 * @param {Record<string, string>} keysMap
 * @returns {string}
 */
function providerBaseUrl(engine, keysMap) {
  if (engine === "local") {
    const url = (keysMap.local_llm_base_url || "").trim() || "http://localhost:11434/v1";
    return url.replace(/\/+$/, "");
  }
  if (engine === "custom") {
    return (keysMap[CUSTOM_CONFIG_KEYS.url] || "").trim().replace(/\/+$/, "");
  }
  const preset = PROVIDER_PRESETS[engine];
  return preset ? preset.baseUrl.replace(/\/+$/, "") : "";
}

/**
 * Resolve the API key for an engine ("" for keyless local LLM).
 * @param {string} engine
 * @param {Record<string, string>} keysMap
 * @returns {string}
 */
function providerApiKey(engine, keysMap) {
  if (engine === "local") return "";
  if (engine === "custom") return (keysMap[CUSTOM_CONFIG_KEYS.apiKey] || "").trim();
  const ck = CONFIG_KEY_BY_ENGINE[engine];
  return (keysMap[ck] || "").trim();
}

/**
 * @param {string} engine
 * @param {Record<string, string>} keysMap - mergeKeys() output
 * @returns {{ baseURL: string, apiKey: string }}
 */
function buildConfig(engine, keysMap) {
  return {
    baseURL: providerBaseUrl(engine, keysMap),
    apiKey: providerApiKey(engine, keysMap),
  };
}

function engineConfigured(engine, keysMap) {
  if (engine === "local") {
    return !!(keysMap.local_llm_base_url || "").trim();
  }
  if (engine === "custom") {
    return (
      !!(keysMap[CUSTOM_CONFIG_KEYS.name] || "").trim() &&
      !!(keysMap[CUSTOM_CONFIG_KEYS.url] || "").trim() &&
      !!(keysMap[CUSTOM_CONFIG_KEYS.apiKey] || "").trim()
    );
  }
  const ck = CONFIG_KEY_BY_ENGINE[engine];
  return !!(keysMap[ck] || "").trim();
}

const LOCAL_LLM_PROBE_MS = 4000;

/**
 * Cheap GET /models on the OpenAI-compatible base URL so we skip listing when the server is down.
 * @param {string} baseURL - e.g. http://localhost:11434/v1 (full API base, no trailing slash)
 */
async function isLocalLlmReachable(baseURL) {
  const base = String(baseURL || "").replace(/\/+$/, "");
  if (!base) return false;
  const url = `${base}/models`;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), LOCAL_LLM_PROBE_MS);
  try {
    const res = await fetch(url, { signal: ac.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Estimate USD cost from models.dev input/output rates (per 1M tokens).
 * @param {string} engine
 * @param {string} innerModelId
 * @param {{ prompt_tokens?: number, completion_tokens?: number }} usage
 * @returns {number}
 */
function estimateCostDollars(engine, innerModelId, usage) {
  return modelsDevPricing.estimateCostDollars(engine, innerModelId, usage);
}

/**
 * @param {string} engine
 * @param {string} innerModelId
 * @param {{ prompt_tokens?: number, completion_tokens?: number }} accumulated
 */
async function estimateUsageFromModelsDev(engine, innerModelId, accumulated) {
  await modelsDevPricing.refreshModelsDevPricingIfNeeded();
  const pricingRow = modelsDevPricing.lookupProviderModelRow(engine, innerModelId);
  const cost = estimateCostDollars(engine, innerModelId, accumulated);
  return normalizeUsage(accumulated, cost, pricingRow != null);
}

/**
 * Auth headers for an engine's OpenAI-compatible `GET /models` request.
 * Anthropic uses native `x-api-key`; OpenRouter adds attribution headers; others use Bearer.
 * @param {string} engine
 * @param {string} apiKey
 * @returns {Record<string, string>}
 */
function modelsListAuthHeaders(engine, apiKey) {
  if (engine === "anthropic") {
    return {
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    };
  }
  /** @type {Record<string, string>} */
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (engine === "openrouter") {
    headers["HTTP-Referer"] = ATTRIBUTION_REFERER;
    headers["X-Title"] = ATTRIBUTION_TITLE;
  }
  return headers;
}

/**
 * List models from an engine's OpenAI-compatible `GET /models` endpoint.
 * @param {string} engine
 * @param {Record<string, string>} keysMap
 * @returns {Promise<Array<{ id: string, name: string, pricing?: { prompt: number, completion: number } }>>}
 */
async function fetchModelsForEngine(engine, keysMap) {
  const baseURL = providerBaseUrl(engine, keysMap);
  if (!baseURL) return [];
  const apiKey = providerApiKey(engine, keysMap);
  const res = await fetchWithTimeout(
    `${baseURL}/models`,
    { headers: modelsListAuthHeaders(engine, apiKey) },
    CATALOG_TIMEOUT_MS,
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const json = await res.json();
  const rows = Array.isArray(json.data)
    ? json.data
    : Array.isArray(json.models)
      ? json.models
      : [];
  const prepared = collapseAliasedModelRows(
    rows
      .filter((row) => row && (row.id || row.name) && isChatCatalogModel(row))
      .map((row) => {
        const rawId = String(row.id || row.name);
        const id = stripRedundantModelsPathSegment(rawId);
        const aliases = Array.isArray(row.aliases)
          ? row.aliases
              .map((a) => stripRedundantModelsPathSegment(String(a || "")))
              .filter(Boolean)
          : [];
        return {
          id,
          name: row.name ? String(row.name) : id,
          aliases,
          rawPricing: engine === "openrouter" ? row.pricing : undefined,
        };
      }),
  );
  return prepared.map((row) => {
    /** @type {{ id: string, name: string, aliases?: string[], pricing?: { prompt: number, completion: number } }} */
    const out = { id: row.id, name: row.name || row.id };
    if (Array.isArray(row.aliases) && row.aliases.length > 0) {
      out.aliases = row.aliases;
    }
    if (engine === "openrouter" && row.rawPricing != null) {
      const p = parseFloat(row.rawPricing.prompt);
      const c = parseFloat(row.rawPricing.completion);
      out.pricing = {
        prompt: Number.isFinite(p) ? p : 0,
        completion: Number.isFinite(c) ? c : 0,
      };
    }
    return out;
  });
}

/**
 * @param {string} engine
 * @param {string} innerModelId
 * @param {string[]} [aliases]
 * @returns {{ input: number, output: number } | null}
 */
function lookupEstimatedPricingRow(engine, innerModelId, aliases) {
  const direct = modelsDevPricing.lookupProviderModelRow(engine, innerModelId);
  if (direct) return direct;
  if (!Array.isArray(aliases)) return null;
  for (const alias of aliases) {
    const row = modelsDevPricing.lookupProviderModelRow(engine, alias);
    if (row) return row;
  }
  return null;
}

/**
 * @param {Record<string, string>} keysMap
 * @returns {Promise<Array<{ id: string, name: string, pricing: { prompt: number, completion: number }, pricingKnown: boolean, pricingEstimated?: boolean }>>}
 */
async function getAllModels(keysMap) {
  const orKey = (keysMap.openrouter_api_key || "").trim();
  await modelsDevPricing.refreshModelsDevPricingIfNeeded();

  const normalized = [];

  for (const engine of ENGINE_IDS) {
    if (!engineConfigured(engine, keysMap)) {
      catalogByEngine[engine] = [];
      continue;
    }
    if (engine === "local") {
      const base = providerBaseUrl(engine, keysMap);
      if (!(await isLocalLlmReachable(base))) {
        catalogByEngine[engine] = [];
        continue;
      }
    }
    let rows;
    try {
      rows = await fetchModelsForEngine(engine, keysMap);
    } catch (e) {
      console.error(`[llm] list models(${engine}) failed:`, e.message);
      catalogByEngine[engine] = [];
      continue;
    }
    catalogByEngine[engine] = rows;
    for (const m of rows) {
      let canonical;
      if (engine === "custom") {
        const prefix = customProviderPrefix(keysMap);
        if (!prefix) continue;
        canonical = `${prefix}/${m.id}`;
      } else {
        canonical = `${engine}/${m.id}`;
      }
      let prompt = 0;
      let completion = 0;
      let pricingKnown = false;
      let pricingEstimated = false;
      if (engine === "openrouter" && m.pricing) {
        prompt = m.pricing.prompt;
        completion = m.pricing.completion;
        pricingKnown = true;
      } else if (engine !== "openrouter") {
        const est = lookupEstimatedPricingRow(engine, m.id, m.aliases);
        if (est) {
          prompt = est.input / 1e6;
          completion = est.output / 1e6;
          pricingKnown = true;
          pricingEstimated = true;
        }
      }
      normalized.push({
        id: canonical,
        name: m.name || m.id,
        pricing: { prompt, completion },
        pricingKnown,
        pricingEstimated,
      });
    }
  }

  if (orKey) {
    const freeCanonical = `openrouter/${FREE_INNER_ID}`;
    if (!normalized.some((x) => x.id === freeCanonical)) {
      normalized.push({
        id: freeCanonical,
        name: "OpenRouter (free)",
        pricing: { prompt: 0, completion: 0 },
        pricingKnown: true,
      });
    }
    catalogByEngine.openrouter = catalogByEngine.openrouter || [];
    if (!catalogByEngine.openrouter.some((m) => m.id === FREE_INNER_ID)) {
      catalogByEngine.openrouter.push({
        id: FREE_INNER_ID,
        name: "OpenRouter (free)",
        pricing: { prompt: 0, completion: 0 },
      });
    }
  }

  return normalized;
}

/**
 * Load chat models for one engine if the catalog slot is empty.
 * @param {string} engine
 * @param {Record<string, string>} keysMap
 */
async function ensureCatalogForEngine(engine, keysMap) {
  if (engine === "openrouter") return;
  const existing = catalogByEngine[engine];
  if (existing && existing.length > 0) return;
  if (!engineConfigured(engine, keysMap)) return;
  if (engine === "local") {
    const base = providerBaseUrl(engine, keysMap);
    if (!(await isLocalLlmReachable(base))) {
      catalogByEngine[engine] = [];
      return;
    }
  }
  try {
    catalogByEngine[engine] = await fetchModelsForEngine(engine, keysMap);
  } catch (e) {
    console.error(`[llm] ensureCatalogForEngine(${engine}):`, e.message);
    catalogByEngine[engine] = [];
  }
}

/**
 * Look up one OpenRouter generation, keeping the HTTP status so callers can tell "not indexed yet" (404) from
 * "bad key" (401) and retry only where a retry can help.
 * @param {string} openrouterApiKey
 * @param {string} generationId
 * @returns {Promise<{ status: number, usage: object | null }>} status 0 means the lookup was not attempted
 */
async function fetchOpenRouterGenerationUsageWithStatus(openrouterApiKey, generationId) {
  const key = (openrouterApiKey || "").trim();
  if (!key || !generationId) return { status: 0, usage: null };
  const url = `${OPENROUTER_BASE}/generation?id=${encodeURIComponent(generationId)}`;
  const res = await fetchWithTimeout(
    url,
    {
      headers: {
        Authorization: `Bearer ${key}`,
        "HTTP-Referer": ATTRIBUTION_REFERER,
        "X-Title": ATTRIBUTION_TITLE,
      },
    },
    GENERATION_LOOKUP_TIMEOUT_MS,
  );
  if (!res.ok) return { status: res.status, usage: null };
  const json = await res.json().catch(() => ({}));
  const data = json.data;
  if (!data) return { status: res.status, usage: null };
  return {
    status: res.status,
    usage: {
      cost: data.total_cost ?? 0,
      prompt_tokens: data.tokens_prompt ?? 0,
      completion_tokens: data.tokens_completion ?? 0,
      total_tokens: (data.tokens_prompt ?? 0) + (data.tokens_completion ?? 0),
    },
  };
}

/**
 * @param {string} openrouterApiKey
 * @param {string} generationId
 */
async function fetchOpenRouterGenerationUsage(openrouterApiKey, generationId) {
  const { usage } = await fetchOpenRouterGenerationUsageWithStatus(openrouterApiKey, generationId);
  return usage;
}

/**
 * @param {object} u
 * @param {number} cost
 * @param {boolean} [costKnown] - if false, UI should not treat $0 as "free" (no pricing match).
 */
function normalizeUsage(u, cost, costKnown) {
  const prompt_tokens = u?.prompt_tokens ?? 0;
  const completion_tokens = u?.completion_tokens ?? 0;
  const total_tokens = prompt_tokens + completion_tokens;
  const out = {
    prompt_tokens,
    completion_tokens,
    total_tokens,
    cost: Number(cost) || 0,
  };
  if (typeof costKnown === "boolean") {
    out.cost_known = costKnown;
  }
  return out;
}

/**
 * OpenRouter returns `usage.cost` (USD) on chat responses; surface it through
 * `providerMetadata.openrouter.cost` for both non-streaming and streaming responses.
 * @type {import('@ai-sdk/openai-compatible').MetadataExtractor}
 */
const openRouterMetadataExtractor = {
  extractMetadata: ({ parsedBody }) => {
    const body = parsedBody || {};
    const cost = body?.usage?.cost ?? body?.cost;
    return Promise.resolve(
      typeof cost === "number" ? { [OPENROUTER_PROVIDER_KEY]: { cost } } : undefined,
    );
  },
  createStreamExtractor: () => {
    let cost;
    return {
      processChunk(chunk) {
        const c = chunk?.usage?.cost ?? chunk?.cost;
        if (typeof c === "number") cost = c;
      },
      buildMetadata() {
        return typeof cost === "number"
          ? { [OPENROUTER_PROVIDER_KEY]: { cost } }
          : undefined;
      },
    };
  },
};

/**
 * xAI returns `usage.cost_in_usd_ticks` (1 USD = 1e10 ticks) on chat responses.
 * Surface converted USD through `providerMetadata.xai.cost`.
 * @type {import('@ai-sdk/openai-compatible').MetadataExtractor}
 */
const xaiMetadataExtractor = {
  extractMetadata: ({ parsedBody }) => {
    const body = parsedBody || {};
    const ticks = body?.usage?.cost_in_usd_ticks ?? body?.cost_in_usd_ticks;
    const cost = modelsDevPricing.costUsdFromXaiTicks(ticks);
    return Promise.resolve(
      typeof cost === "number" ? { [XAI_PROVIDER_KEY]: { cost } } : undefined,
    );
  },
  createStreamExtractor: () => {
    let cost;
    return {
      processChunk(chunk) {
        const ticks = chunk?.usage?.cost_in_usd_ticks ?? chunk?.cost_in_usd_ticks;
        const c = modelsDevPricing.costUsdFromXaiTicks(ticks);
        if (typeof c === "number") cost = c;
      },
      buildMetadata() {
        return typeof cost === "number"
          ? { [XAI_PROVIDER_KEY]: { cost } }
          : undefined;
      },
    };
  },
};

/**
 * Build an OpenAI-compatible provider for the engine, applying OpenRouter routing/attribution/cost.
 * @param {string} engine
 * @param {Record<string, string>} keysMap
 */
function buildSdkProvider(engine, keysMap, fetchImpl = null) {
  const baseURL = providerBaseUrl(engine, keysMap);
  if (!baseURL) {
    throw new Error(`No base URL configured for provider "${engine}"`);
  }
  const apiKey = providerApiKey(engine, keysMap);
  const isOpenRouter = engine === "openrouter";
  const name =
    engine === "custom" ? customProviderPrefix(keysMap) || "custom" : engine;

  /** @type {Record<string, string>} */
  const headers = {};
  if (isOpenRouter) {
    headers["HTTP-Referer"] = ATTRIBUTION_REFERER;
    headers["X-Title"] = ATTRIBUTION_TITLE;
  }

  /** @type {import('@ai-sdk/openai-compatible').OpenAICompatibleProviderSettings} */
  const settings = {
    name,
    baseURL,
    includeUsage: true,
  };
  if (apiKey) settings.apiKey = apiKey;
  if (fetchImpl) settings.fetch = fetchImpl;
  if (Object.keys(headers).length > 0) settings.headers = headers;
  if (isOpenRouter) {
    settings.transformRequestBody = (args) => ({
      ...args,
      provider: OPENROUTER_PROVIDER,
    });
    settings.metadataExtractor = openRouterMetadataExtractor;
  } else if (engine === "xai") {
    settings.metadataExtractor = xaiMetadataExtractor;
  }
  return createOpenAICompatible(settings);
}

function isAbortError(error) {
  if (!error) return false;
  const name = error.name || "";
  return (
    name === "AbortError" ||
    name === "TimeoutError" ||
    name === "ResponseAborted" ||
    /abort/i.test(String(error.message || ""))
  );
}

/**
 * Map an AI SDK / fetch error into an Error carrying a clean message and `.status` (when available),
 * so the web SSE route and renderer can preserve 401/404 handling.
 * @param {unknown} e
 * @param {string} engine
 * @returns {Error}
 */
function normalizeSdkError(e, engine) {
  const err = e || {};
  const status = err.statusCode ?? err.status ?? err.responseStatus;
  let msg = err.message ? String(err.message) : String(e);
  const body = err.responseBody ?? err.data ?? err.body;
  if (body != null) {
    try {
      const parsed = typeof body === "string" ? JSON.parse(body) : body;
      msg = extractApiErrorMessage(parsed, msg);
    } catch {
      if (typeof body === "string" && body) msg = body.slice(0, 500);
    }
  }
  if (engine === "openrouter") {
    msg = normalizeOpenRouterKeyErrorMessage(msg) || msg;
  }
  const out = new Error(msg);
  if (status) out.status = status;
  return out;
}

/**
 * True when a provider rejects a non-default / deprecated `temperature` value
 * (e.g. OpenAI gpt-5-mini, Anthropic Opus 4.7+).
 * @param {unknown} error
 */
function isTemperatureUnsupportedError(error) {
  const err = error || {};
  const parts = [err.message, err.responseBody, err.cause?.message];
  if (err.data && typeof err.data === "object") {
    parts.push(err.data.message, err.data.error?.message, err.data.code, err.data.error?.code);
  }
  try {
    parts.push(JSON.stringify(err.data));
  } catch {
    /* ignore */
  }
  const msg = parts
    .filter((p) => p != null)
    .map((p) => String(p))
    .join(" ")
    .toLowerCase();
  if (!msg.includes("temperature")) return false;
  return (
    msg.includes("unsupported") ||
    msg.includes("deprecated") ||
    msg.includes("does not support") ||
    msg.includes("only the default") ||
    msg.includes("unsupported_value")
  );
}

/**
 * Models that reject non-default `temperature` — omit the param so the provider default is used.
 * @param {string} innerModelId
 */
function shouldOmitTemperatureForModel(innerModelId) {
  const id = String(innerModelId || "").toLowerCase();
  // OpenAI GPT-5 / o-series: often only allow the default temperature
  if (/(^|\/)(gpt-5|o1|o3|o4)([.\-/]|$)/.test(id)) return true;
  // Anthropic Claude 4.6+ (opus/sonnet): temperature deprecated on several SKUs
  if (/claude-(opus|sonnet)-4([.-]([6-9]|\d{2}))/.test(id)) return true;
  return false;
}

/** Prevent AI SDK leftover promise rejections from dumping APICallError to the console. */
function silenceStreamResultSideEffects(result) {
  if (!result || typeof result !== "object") return;
  for (const key of ["usage", "response", "text", "reasoning", "reasoningText", "totalUsage"]) {
    const p = result[key];
    if (p && typeof p.then === "function") {
      Promise.resolve(p).catch(() => {});
    }
  }
}

/**
 * Stream chat completions for any engine through the OpenAI-compatible AI SDK transport.
 * Emits text via `onText` and synthesized OpenAI-style SSE lines via `onSseLine`, then a final
 * usage line + `[DONE]`. Cost is exact for OpenRouter (`usage.cost`) and xAI
 * (`cost_in_usd_ticks`); other engines are estimated from models.dev pricing.
 *
 * If the provider rejects `temperature`, the call is retried once without that parameter
 * (model default), so translate/benchmark flows keep working on gpt-5-mini / Claude Opus 4.7+.
 *
 * @param {string} canonicalModelId
 * @param {Array<{role: string, content: string}>} messages
 * `opts.deadline` (from `createStreamDeadline`) bounds the provider call. A fired deadline throws a
 * DeadlineError. A user abort resolves with `aborted: true` and no usage.
 *
 * @param {{ temperature?: number, signal?: AbortSignal, keysMap: Record<string,string>, deadline?: object }} opts
 * @param {{ onSseLine?: (line: string) => void, onText?: (text: string) => void }} [handlers]
 * @returns {Promise<{ usage: object|null, aborted: boolean, generationId: string|null }>}
 */
async function streamCompletion(canonicalModelId, messages, opts, handlers = {}) {
  const keysMap = opts.keysMap;
  if (!keysMap) throw new Error("keysMap is required");

  const { engine, innerModelId } = resolveEngine(canonicalModelId, keysMap);
  const omitTemperature =
    opts.omitTemperature === true || shouldOmitTemperatureForModel(innerModelId);
  // `undefined` = omit param (provider default). Known GPT-5 / Claude 4.6+ SKUs reject 0.3.
  const temperature = omitTemperature
    ? undefined
    : opts.temperature !== undefined
      ? opts.temperature
      : 0.3;
  const signal = opts.signal;
  const { onSseLine, onText } = handlers;

  if (!engineConfigured(engine, keysMap)) {
    throw new Error(`No API key or URL configured for provider "${engine}"`);
  }

  const deadline = opts.deadline || null;
  const provider = buildSdkProvider(engine, keysMap, deadline ? deadline.fetch : null);

  const systemText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const chatMessages = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role, content: m.content }));

  /**
   * @param {number | undefined} temp
   * @returns {Promise<{ aborted: boolean, sdkUsage: object | null, providerMetadata: object | null, generationId: string | null }>}
   */
  async function runOnce(temp) {
    const result = streamText({
      model: provider(innerModelId),
      ...(systemText ? { system: systemText } : {}),
      messages: chatMessages,
      ...(temp !== undefined ? { temperature: temp } : {}),
      abortSignal: signal,
    });

    let aborted = false;
    let emittedText = false;
    try {
      for await (const piece of result.textStream) {
        if (!piece) continue;
        emittedText = true;
        if (deadline) deadline.touch();
        if (onText) onText(piece);
        if (onSseLine) {
          onSseLine(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: piece } }],
              id: `aisdk-${engine}`,
            })}`,
          );
        }
      }
    } catch (e) {
      silenceStreamResultSideEffects(result);
      // A fired deadline is a provider failure (504), not a client abort, so check it first.
      const deadlineError = deadline?.expiredError?.() ?? null;
      if (deadlineError) {
        throw deadlineError;
      }
      if (signal?.aborted || isAbortError(e)) {
        aborted = true;
      } else if (
        temp !== undefined &&
        !emittedText &&
        isTemperatureUnsupportedError(e)
      ) {
        const retryErr = new Error("TEMPERATURE_RETRY");
        retryErr.cause = e;
        throw retryErr;
      } else {
        throw normalizeSdkError(e, engine);
      }
    }

    let sdkUsage = null;
    let providerMetadata = null;
    let generationId = null;
    if (!aborted) {
      try {
        sdkUsage = await result.usage;
      } catch {
        /* usage unavailable */
      }
      try {
        providerMetadata = await result.providerMetadata;
      } catch {
        /* metadata unavailable */
      }
      try {
        const response = await result.response;
        generationId = response?.id || null;
      } catch {
        /* response metadata unavailable */
      }
    }
    return { aborted, sdkUsage, providerMetadata, generationId };
  }

  let run;
  try {
    run = await runOnce(temperature);
  } catch (e) {
    if (e && e.message === "TEMPERATURE_RETRY") {
      run = await runOnce(undefined);
    } else {
      throw e;
    }
  }

  const { sdkUsage, providerMetadata, generationId } = run;

  // The client aborted: the provider's final usage was never read, so no usage is reported.
  if (run.aborted) {
    return { usage: null, aborted: true, generationId: null };
  }

  const accumulated = {
    prompt_tokens: sdkUsage?.inputTokens ?? 0,
    completion_tokens: sdkUsage?.outputTokens ?? 0,
  };

  let usage;
  if (engine === "openrouter") {
    const metaCost = providerMetadata?.[OPENROUTER_PROVIDER_KEY]?.cost;
    let generationUsage = null;
    if (!hasStreamCost(metaCost) && generationId) {
      const openrouterKey = (keysMap.openrouter_api_key || "").trim();
      generationUsage = await lookupGenerationWithRetry(
        (id) => fetchOpenRouterGenerationUsage(openrouterKey, id),
        generationId,
      );
    }
    if (generationUsage) {
      accumulated.prompt_tokens = generationUsage.prompt_tokens;
      accumulated.completion_tokens = generationUsage.completion_tokens;
    }
    const resolved = resolveOpenRouterCost({ metaCost, generationUsage });
    usage = normalizeUsage(accumulated, resolved.cost, resolved.costKnown);
  } else if (engine === "xai") {
    const metaCost = providerMetadata?.[XAI_PROVIDER_KEY]?.cost;
    if (typeof metaCost === "number" && Number.isFinite(metaCost)) {
      usage = normalizeUsage(accumulated, metaCost, true);
    } else {
      usage = await estimateUsageFromModelsDev(engine, innerModelId, accumulated);
    }
  } else {
    usage = await estimateUsageFromModelsDev(engine, innerModelId, accumulated);
  }

  if (onSseLine) {
    onSseLine(`data: ${JSON.stringify({ usage, generation_id: generationId ?? null })}`);
    onSseLine("data: [DONE]");
  }
  return { usage, aborted: false, generationId: generationId ?? null };
}

module.exports = {
  ENGINE_IDS,
  PROVIDER_PRESETS,
  CONFIG_KEY_BY_ENGINE,
  ENV_KEY_BY_ENGINE,
  CUSTOM_CONFIG_KEYS,
  CUSTOM_ENV_KEYS,
  ENCRYPTED_CONFIG_KEYS,
  FREE_INNER_ID,
  PROVIDER_TEST_SUCCESS_I18N,
  resolveEngine,
  customProviderPrefix,
  mergeKeys,
  readEnvNonBlank,
  providerDisplayName,
  extractApiErrorMessage,
  isOpenRouterKeyAuthFailureMessage,
  normalizeOpenRouterKeyErrorMessage,
  testProviderAuth,
  buildProviderTestRequest,
  listLlmEnvVarsPresent,
  buildConfig,
  engineConfigured,
  getAllModels,
  ensureCatalogForEngine,
  streamCompletion,
  fetchOpenRouterGenerationUsage,
  fetchOpenRouterGenerationUsageWithStatus,
  catalogByEngine,
  estimateCostDollars,
  OPENROUTER_BASE,
};
