/**
 * Routes: GET /api/status, /api/build-info, /api/key
 */

const fs = require("fs");
const express = require("express");
const {
  mergeKeys,
  engineConfigured,
  readEnvNonBlank,
  ENGINE_IDS,
  CONFIG_KEY_BY_ENGINE,
  ENV_KEY_BY_ENGINE,
  CUSTOM_ENV_KEYS,
  OPENROUTER_BASE,
  providerDisplayName,
  testProviderAuth,
} = require("../../shared/llm");
const { readServerTimeZoneFromEnv } = require("../../shared/displayTimeZone.js");
const { PROVIDER_CHECK_TIMEOUT_MS, fetchWithTimeout } = require("../../shared/llm/deadlines");
const { requireAdmin } = require("../utils/authMiddleware.js");

/** Provider check and OpenRouter key info results are reused for this long. */
const PROVIDER_CHECK_CACHE_MS = 60_000;

/**
 * @param {() => object} readConfig
 * @param {string} buildTimestampPath
 * @param {object} log
 */
module.exports = function createStatusRouter(
  readConfig,
  buildTimestampPath,
  log,
) {
  const router = express.Router();

  /**
   * Local, cheap status: configuration only, with no provider call and no outbound request. The provider
   * connectivity check lives at GET /api/status/provider and is admin-only.
   */
  router.get("/status", (req, res) => {
    try {
      const keysMap = mergeKeys(readConfig());
      const configuredEngines = ENGINE_IDS.filter((e) => engineConfigured(e, keysMap));
      const apiKeySet = configuredEngines.length > 0;
      res.json({
        apiKeySet,
        // Configuration only: a provider key is present. Validity is reported by /api/status/provider.
        apiKeyValid: apiKeySet,
        providerChecked: false,
        message: apiKeySet
          ? "Provider keys are configured. Connectivity is not checked on this endpoint."
          : "No LLM provider keys or Local LLM URL are configured.",
        configuredEngines,
        serverTimeZone: readServerTimeZoneFromEnv(),
      });
    } catch (err) {
      log.error("[API] GET /api/status - Error: " + err.message, {
        stack: err.stack,
      });
      res.json({
        apiKeySet: false,
        apiKeyValid: false,
        providerChecked: false,
        message: err.message || "Failed to verify configuration.",
        configuredEngines: [],
        serverTimeZone: readServerTimeZoneFromEnv(),
      });
    }
  });

  /** Admin-only provider check. Cached so repeated loads do not repeatedly hit the provider. Failures are not cached. */
  let providerCheckCache = null;
  router.get("/status/provider", requireAdmin, async (req, res) => {
    const force = req.query.refresh === "1";
    if (!force && providerCheckCache && Date.now() - providerCheckCache.at < PROVIDER_CHECK_CACHE_MS) {
      return res.json({ ...providerCheckCache.result, cached: true });
    }
    try {
      const keysMap = mergeKeys(readConfig());
      const configuredEngines = ENGINE_IDS.filter((e) => engineConfigured(e, keysMap));
      let result;
      if (configuredEngines.length === 0) {
        result = {
          apiKeySet: false,
          apiKeyValid: false,
          message: "No LLM provider keys or Local LLM URL are configured.",
          configuredEngines: [],
        };
      } else if (engineConfigured("openrouter", keysMap)) {
        const key = (keysMap.openrouter_api_key || "").trim();
        const keyRes = await fetchWithTimeout(
          `${OPENROUTER_BASE}/models`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${key}`,
              "HTTP-Referer": "https://github.com/wsj-br/transrewrt",
              "X-Title": "Transrewrt",
            },
          },
          PROVIDER_CHECK_TIMEOUT_MS,
        );
        const apiKeyValid = keyRes.ok;
        result = {
          apiKeySet: true,
          apiKeyValid,
          message: apiKeyValid
            ? "OpenRouter API key is valid."
            : keyRes.status === 401
              ? "OpenRouter API key is invalid or expired."
              : `OpenRouter key check failed (HTTP ${keyRes.status}).`,
          configuredEngines,
        };
      } else {
        result = {
          apiKeySet: true,
          apiKeyValid: true,
          message: "Non-OpenRouter providers configured; connectivity not verified by this check.",
          configuredEngines,
        };
      }
      providerCheckCache = { at: Date.now(), result: { ...result, checkedAt: new Date().toISOString() } };
      return res.json({ ...providerCheckCache.result, cached: false });
    } catch (err) {
      log.error("[API] GET /api/status/provider - Error: " + err.message, { stack: err.stack });
      return res.json({
        apiKeySet: true,
        apiKeyValid: false,
        message: err.message || "Provider check failed.",
        configuredEngines: [],
        cached: false,
      });
    }
  });

  router.get("/build-info", (req, res) => {
    try {
      if (!fs.existsSync(buildTimestampPath)) {
        return res.json({ buildTimestamp: null });
      }
      const content = fs.readFileSync(buildTimestampPath, "utf8").trim();
      res.json({ buildTimestamp: content || null });
    } catch (err) {
      log.error("[API] GET /api/build-info - Error: " + err.message, {
        stack: err.stack,
      });
      res.json({ buildTimestamp: null });
    }
  });

  /** Account-wide OpenRouter key info, reused for PROVIDER_CHECK_CACHE_MS to limit provider calls. */
  let keyInfoCache = null;
  router.get("/key", async (req, res) => {
    try {
      const keysMap = mergeKeys(readConfig());
      const key = (keysMap.openrouter_api_key || "").trim();
      if (!key) {
        return res
          .status(400)
          .json({ error: "OpenRouter API key is not configured." });
      }
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      if (keyInfoCache && Date.now() - keyInfoCache.at < PROVIDER_CHECK_CACHE_MS) {
        return res.json(keyInfoCache.data);
      }
      const keyUrl = `${OPENROUTER_BASE}/key`;
      const keyRes = await fetchWithTimeout(
        keyUrl,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${key}`,
            "HTTP-Referer": "https://github.com/wsj-br/transrewrt",
            "X-Title": "Transrewrt",
          },
        },
        PROVIDER_CHECK_TIMEOUT_MS,
      );
      const data = await keyRes.json().catch(() => ({}));
      if (!keyRes.ok) return res.status(keyRes.status).json(data);
      keyInfoCache = { at: Date.now(), data };
      log.info("API key usage", { status: keyRes.status, data });
      return res.json(data);
    } catch (err) {
      log.error("[API] GET /api/key - Error: " + err.message, {
        stack: err.stack,
      });
      res
        .status(500)
        .json({ error: err.message || "Failed to fetch key info." });
    }
  });

  router.get("/provider-keys", requireAdmin, async (req, res) => {
    try {
      const providers = ENGINE_IDS.map((provider) => {
        if (provider === "custom") {
          const allCustom = ["name", "url", "apiKey"].every((field) =>
            readEnvNonBlank(process.env, CUSTOM_ENV_KEYS[field]),
          );
          const displayName = readEnvNonBlank(process.env, CUSTOM_ENV_KEYS.name);
          return {
            provider,
            label: displayName || providerDisplayName(provider),
            configured: allCustom,
            envConfigured: allCustom,
            message: allCustom
              ? "Configured from environment."
              : "Not configured in environment.",
            recommendedAction: allCustom
              ? ""
              : "Set CUSTOM_PROVIDER_NAME, CUSTOM_PROVIDER_URL, and CUSTOM_PROVIDER_API_KEY in your Docker environment.",
            source: allCustom ? "environment" : "none",
          };
        }
        const envKey = ENV_KEY_BY_ENGINE[provider];
        const envConfigured = !!readEnvNonBlank(process.env, envKey);
        const configured = envConfigured;
        return {
          provider,
          label: providerDisplayName(provider),
          configured,
          envConfigured,
          message: configured ? "Configured from environment." : "Not configured in environment.",
          recommendedAction: configured
            ? ""
            : "Review your Docker environment configuration for this API key.",
          source: envConfigured ? "environment" : "none",
        };
      }).filter((row) => row.envConfigured && row.provider !== "local");
      res.json({
        providers,
      });
    } catch (err) {
      log.error("[API] GET /api/provider-keys - Error: " + err.message, {
        stack: err.stack,
      });
      res.status(500).json({ error: err.message || "Failed to load API key status." });
    }
  });

  router.post("/provider-test", requireAdmin, async (req, res) => {
    try {
      const provider = String(req.body?.provider || "").trim();
      if (!ENGINE_IDS.includes(provider)) {
        return res.status(400).json({ error: "Unsupported provider." });
      }
      const merged = mergeKeys(readConfig());
      if (provider === "custom") {
        const extras = {
          baseURL: merged.custom_provider_url || "",
          displayName: merged.custom_provider_name || "",
          apiKey: merged.custom_provider_api_key || "",
          keysMap: merged,
        };
        const result = await testProviderAuth(provider, extras.apiKey, extras);
        const response = {
          provider,
          status: result.ok ? "success" : "error",
          message: result.ok
            ? result.message
            : `${result.message} Review this API key in your Docker environment configuration.`,
          successI18n: result.successI18n,
        };
        return res.status(result.ok ? 200 : 400).json(response);
      }
      const value = merged[CONFIG_KEY_BY_ENGINE[provider]] || "";
      const result = await testProviderAuth(provider, value);
      const response = {
        provider,
        status: result.ok ? "success" : "error",
        message: result.ok
          ? result.message
          : `${result.message} Review this API key in your Docker environment configuration.`,
        successI18n: result.successI18n,
      };
      return res.status(result.ok ? 200 : 400).json(response);
    } catch (err) {
      log.error("[API] POST /api/provider-test - Error: " + err.message, {
        stack: err.stack,
      });
      return res.status(500).json({ error: err.message || "Failed to test API key." });
    }
  });

  return router;
};
