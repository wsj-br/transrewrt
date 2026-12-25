/**
 * Provider secret settings. Every server and main-process secret key ends with `_api_key`
 * (see `ENCRYPTED_CONFIG_KEYS` in `src/shared/llm/index.js`). Secret values are write-only in the renderer:
 * the UI only reads the `<key>_configured` flag that the server or main process returns.
 */

const SECRET_SUFFIX = "_api_key";
const CONFIGURED_SUFFIX = "_configured";

export function isSecretSettingKey(key: string): boolean {
  return key.endsWith(SECRET_SUFFIX);
}

export function configuredFlagForSecret(key: string): string {
  return `${key}${CONFIGURED_SUFFIX}`;
}

export function hasSecretSettingValue(value: unknown): boolean {
  return value != null && String(value).trim() !== "";
}

/** Copy of a settings object without secret values. Derived `*_configured` flags are kept. */
export function withoutSecretSettings(config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (!isSecretSettingKey(key)) out[key] = value;
  }
  return out;
}
