# Transrewrt - System Overview

Technical architecture, folder structure, tech stack, and design decisions for the Transrewrt application.

<!-- START doctoc generated TOC please keep comment here to allow auto update -->
<!-- DON'T EDIT THIS SECTION, INSTEAD RE-RUN doctoc TO UPDATE -->
**Table of Contents**

- [Product](#product)
- [Architecture](#architecture)
- [Tech Stack](#tech-stack)
- [LLM integration and provider support](#llm-integration-and-provider-support)
- [Security and encryption](#security-and-encryption)
  - [Electron (desktop)](#electron-desktop)
  - [Web / Docker](#web--docker)
  - [Shared practices](#shared-practices)
- [Folder Structure](#folder-structure)
- [Design Decisions](#design-decisions)
  - [Translate and Rewrite workspaces (rephrase)](#translate-and-rewrite-workspaces-rephrase)
- [Easy mode and presets catalog](#easy-mode-and-presets-catalog)
  - [AI experience (Easy vs Advanced)](#ai-experience-easy-vs-advanced)
  - [Presets catalog file and sync](#presets-catalog-file-and-sync)
  - [Development presets editor](#development-presets-editor)
- [Config and State](#config-and-state)
  - [Electron (desktop)](#electron-desktop-1)
  - [Web / Docker](#web--docker-1)
- [Settings UI](#settings-ui)
- [Native Modules](#native-modules)

<!-- END doctoc generated TOC please keep comment here to allow auto update -->



---

## Product

**Transrewrt** is an AI-powered text tool that provides **translation**, **rewrite** (style transformation), and **transform** (transform prompts) using **multiple LLM backends** (OpenRouter, native vendor APIs, Local LLM, etc.). By default the app uses **Easy** mode: curated **presets** (**Free (OpenRouter)**, **Standard**, **Advanced**, **Technical**) mapped to models per **provider**, without picking raw model IDs. **Advanced** mode exposes the classic per-model toolbar and **Settings → Models** list. When **execution history** is enabled, past runs (input/output text and metadata) are stored in the app database and browsable from the **History** sidebar view. The same codebase runs as:

- **Desktop**: Electron app (Windows, Linux).
- **Web**: Docker web app served from a container (or local Express server).

Both modes share the same React renderer; **where settings and secrets live**, **how config is loaded**, and **where LLM requests run** differ by runtime.

---

## Architecture

The application uses **runtime environment detection** to switch between Electron and Web/Docker. The renderer detects the presence of `window.electronAPI` (Electron) or uses the web API client (browser).

```mermaid
flowchart TB
  subgraph renderer [Shared React Renderer]
    UI[Translate / Rewrite / Transform / Dashboard / History / Settings / Preset or model toolbar]
    ConfigMgr[configManager]
    ApiSvc[apiService]
    UI --> ConfigMgr
    UI --> ApiSvc
  end

  subgraph electron [Electron]
    Main[main.js]
    Preload[preload.js]
    LlmIPC[llm IPC handlers]
    Main --> Preload
    Preload --> ConfigMgr
    ConfigMgr --> Main
    ApiSvc --> LlmIPC
    LlmIPC --> Main
    Main --> Providers[LLM providers APIs]
  end

  subgraph web [Web / Docker]
    Server[src/server/index.js]
    LlmRoutes["/api/llm/*"]
    ConfigMgr --> Server
    ApiSvc --> LlmRoutes
    Server --> LlmRoutes
    LlmRoutes --> Providers
  end

  renderer --> electron
  renderer --> web
```

| Mode | Config / preferences | LLM calls | Settings UI |
|------|----------------------|-----------|-------------|
| **Electron** | Single local `config.json` (path from main: user data / project / portable); provider secrets stay in main; renderer gets **sanitized** config over IPC | **IPC** `llm:stream` / `llm:abort` / `llm:models` - main process runs the shared LLM layer (Vercel AI SDK) and reaches providers | Separate window or modal |
| **Web/Docker** | **Global** `config.json`: **server-only** keys (provider secrets, `web_session_timeout`). **Per user** (signed in): workspace + UI prefs in SQLite `user_preferences` merged on `GET/POST /api/config` | **SSE** `POST /api/llm/stream` (+ `GET /api/llm/models`, etc.); browser never receives provider keys | Inline modal |

In web mode, provider API keys are stored only in server config or environment; the client talks to `/api/llm/*` without embedding secrets.

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| **Frontend** | React 19, Tailwind v4 + shadcn/Radix primitives, react-i18next (key-as-default, locales in `src/renderer/locales/`), Webpack 5, Babel, TypeScript. Build target `web` for both Electron and browser. **AppRoot** applies `dir` for RTL via `useDirection` (see `i18n.ts`). |
| **Desktop** | Electron 44 (Node 24). Main: [src/main/main.js](../src/main/main.js). Preload: [src/main/preload.js](../src/main/preload.js). LLM IPC: [src/main/ipc/llmIpc.js](../src/main/ipc/llmIpc.js). Custom `app://` protocol for production renderer. |
| **Web server** | Express 5 ([src/server/index.js](../src/server/index.js)). Static `dist/`, session auth (cookie + SQLite `sessions`, Argon2 passwords), `/api/config`, `/api/llm/*` (streaming), `/api/calls/*`, `/api/glossary/*`, users and custom prompts routes. SQLite (**better-sqlite3**): `users`, `user_preferences`, `sessions`, `api_calls`, `action_content`, `custom_prompts`, `glossary_terms`, etc. (`transrewrt.db` under the data directory). |
| **LLM integration** | Shared [src/shared/llm/index.js](../src/shared/llm/index.js) uses the **Vercel AI SDK** (`ai` + `@ai-sdk/openai-compatible`) for chat streaming and provider-catalog listing. See [LLM integration and provider support](#llm-integration-and-provider-support). |

---

## LLM integration and provider support

The Node-side LLM stack uses the **[Vercel AI SDK](https://sdk.vercel.ai/)** (`streamText` from `ai`) with **`@ai-sdk/openai-compatible`** so every engine is reached over its OpenAI-compatible HTTP endpoint (pre-configured base URLs in [src/shared/llm/index.js](../src/shared/llm/index.js)). That module also owns **namespaced model ids**, **models.dev pricing** (bundled snapshot + 24h refresh), **OpenRouter** billed `usage.cost` (generation-id where applicable), and **xAI** billed `cost_in_usd_ticks`. The same module is required from **Electron main** ([llmIpc.js](../src/main/ipc/llmIpc.js)) and the **Express server** ([apiLlm.js](../src/server/routes/apiLlm.js)).

**Supported engines** (each maps to a config key and optional env var - see `CONFIG_KEY_BY_ENGINE` / `ENV_KEY_BY_ENGINE` in `shared/llm/index.js`):

| Engine | Role |
|--------|------|
| **openrouter** | Routed OpenRouter models (`openrouter/<innerId>`); catalog and pricing; OpenRouter-specific headers/routing and generation-id cost when available. |
| **openai**, **anthropic**, **google**, **deepseek**, **groq**, **mistralai**, **xai**, **cerebras**, **nvidia**, **alibaba**, **apifun** | Direct vendor OpenAI-compatible APIs; model ids look like `openai/gpt-4o`, `google/gemini-2.5-flash`, `nvidia/…`, etc. |
| **custom** | User-defined OpenAI-compatible base URL (`custom_provider_url` / `CUSTOM_PROVIDER_URL`) plus optional name and API key. |
| **local** | **Local LLM** — OpenAI-compatible server (`local` / `local/…` model ids). Config/env: `local_llm_base_url` / `LOCAL_LLM_URL` (not a secret key). Easy-mode selection: `easy_local_llm_model`. |

**Local LLM URL**: The value is the **full** OpenAI-compatible API base (for example `http://localhost:11434/v1` for Ollama, or an LM Studio / llama.cpp base). The app does **not** append `/v1` automatically — include the path your server expects. Default when unset: `http://localhost:11434/v1`. Settings **Test** and catalog reachability use `GET …/models` on that base (not Ollama’s legacy `/api/tags`).

**Model ids** must be **namespaced** (`engine/innerModelId`). Unknown engines are rejected at resolve time. **mergeKeys()** builds the credential map from **saved config plus `process.env`**, with **config winning** over env for the same logical key, so Docker/Electron can override env with UI-saved keys.

**Pricing / “free” UI**: OpenRouter and xAI use billed per-request cost when the API returns it. Other engines estimate from **models.dev** rates (`src/shared/llm/modelsDevPricing.js`, bundled snapshot + 24h refresh). Direct engines mark list prices as estimated - see `modelPricingUtils` and CHANGELOG entries on “Cost not available” / free models.

**Temperature**: Chat completions omit `temperature` for GPT-5 / o-series and Claude 4.6+ models that reject non-default values, and retry once without it if a provider still rejects temperature at runtime.

---

## Security and encryption

### Electron (desktop)

- **At-rest API keys**: Provider secret fields listed in `ENCRYPTED_CONFIG_KEYS` ([shared/llm/index.js](../src/shared/llm/index.js) - all engine API keys including `custom_provider_api_key`; **Local LLM** URL and custom provider URL/name are not encrypted) are stored in `config.json` as **AES-256-CBC** ciphertext with a random **IV** per value, prefixed with `enc:`. Implementation: [src/main/encryption.js](../src/main/encryption.js) (`encryptApiKey` / `decryptApiKey`). A **32-byte** encryption key is stored in `transrewrt.key` (hex) beside `config.json` ([getKeyFilePath](../src/main/configPath.js)).
- **Renderer never sees raw secrets**: `config:get` ([configIpc.js](../src/main/ipc/configIpc.js)) **strips** those fields and exposes only `*_configured` flags plus `llm_configured`. The renderer must not receive secrets via `config:setAll` either - encrypted keys are **ignored** in the payload (`ENCRYPTED_CONFIG_KEYS` are skipped when merging).
- **Building LLM requests**: Main exposes `config:getSecretsForRequest`, which returns `mergeKeys(cache)` (plain secrets for the main process only) so streaming and tests run in **main**, not in the renderer.
- **Legacy helpers** in `encryption.js` for `key_seed` remain for decrypting old values if present; the **Transrewrt proxy** feature that used them has been **removed** from the product.

### Web / Docker

- **Passwords**: User passwords are hashed with **Argon2id** (see [reset-web-password.js](../scripts/reset-web-password.js) and server auth).
- **Sessions**: Cookie `transrewrt_session` with `HttpOnly`, `SameSite=Strict`, and `Secure` in production ([auth.js](../src/server/routes/auth.js), [sessionConfig.js](../src/server/utils/sessionConfig.js)). SQLite `sessions` table; periodic cleanup of stalled/expired rows. Startup fails if production would issue a non-Secure cookie on a public listener, or Secure cookies on a public listener without `TRUST_PROXY`.
- **Secrets**: Provider keys live in **server** `config.json` and/or **environment variables**; `GET /api/config` merges **server-global** keys only for **admins** ([webConfigKeys.js](../src/server/utils/webConfigKeys.js), [config route](../src/server/routes/config.js)). Non-admins cannot POST server-global keys.
- **Transport**: The process listens on loopback by default (`HOST=127.0.0.1`). Docker images listen on `0.0.0.0` inside the container and set `TRUST_PROXY=1`; Compose publishes `127.0.0.1:5000:5000`. Put a TLS reverse proxy in front for remote access. Responses include baseline security headers and HSTS when `req.secure` is true.
- **Backups**: Full configuration archives are wrapped with a user passphrase (scrypt and AES-256-GCM). They still contain provider keys and password hashes. Older unencrypted ZIP files still restore, with a warning.

### Shared practices

- **Preload**: Only explicit, narrow IPC surfaces ([preload.js](../src/main/preload.js)); no `nodeIntegration` in renderer for secrets. Main validates the sender frame URL, denies navigation away from `app://`, allowlists `https:` before `shell.openExternal`, and writes debug files through fixed names under `userData`.
- **SQLite**: `PRAGMA foreign_keys = ON` where schema relies on referential integrity (e.g. `action_content` → `api_calls`); see CHANGELOG / `appSchema.js`.

---

## Folder Structure

All application source lives under `src/`: main (Electron), renderer (React), server (Express for web/Docker), and shared (DB schema + LLM helpers).

```text/plain
├── easy-mode-config/
│   └── presets.json        # Canonical Easy-mode presets catalog (version, model_ids, translations)
├── presets/
│   ├── presets-editor/     # Catalog editor (not shipped in Electron/Docker)
│   ├── presets-check/      # Model-availability checker for cron
│   └── presets-shared/     # Ranking and benchmark helpers shared by the two tools
├── dev/                    # Development documentation
├── src/
│   ├── main/              # Electron only
│   │   ├── main.js        # Main process, IPC, config path, appDb
│   │   ├── preload.js     # Exposes safe APIs to renderer
│   │   ├── ipc/           # llmIpc.js, presetsIpc.js (read / remote sync)
│   │   ├── configPath.js  # config.json, presets.json paths (user data dir)
│   │   └── appDb.js       # SQLite: api_calls, action_content, custom_prompts
│   ├── renderer/          # Shared React app
│   │   ├── components/    # App, PresetSelector, HistoryPage, SettingsPanel, …
│   │   ├── contexts/      # AppContext (mode, presets, easy provider)
│   │   ├── hooks/         # useProcessing, useWordAlternatives, useCostTracking, …
│   │   ├── services/      # apiService (translate / rephrase / word alternatives / rewrite / transform / models)
│   │   ├── utils/         # configManager, webApiClient, presets/presetsManager, …
│   │   ├── locales/       # i18n JSON (strings.json, per-locale bundles)
│   │   ├── styles/        # tailwind.css, main.css
│   │   └── index.tsx      # Entry; i18n, AppRoot (AppProvider), App
│   ├── server/
│   │   ├── index.js       # Express app; resolves default presets path (repo / Docker)
│   │   ├── logger.js
│   │   ├── db/appDb.js    # Web DB init, migrations, user_preferences helpers
│   │   ├── routes/        # config, auth, apiLlm, presets, glossary, calls, customPrompts, users, …
│   │   └── utils/         # configFile, webConfigKeys, …
│   ├── shared/
│   │   ├── db/appSchema.js
│   │   ├── llm/index.js   # Vercel AI SDK bridge, keys, streaming (main + server)
│   │   └── presetsCatalog.js  # Remote URL, merge rules, 6 h sync throttle (main + server)
│   └── config-defaults/
│       ├── config_default.json   # default mode: "easy"
│       ├── transform-prompts.json
│       └── prompts.json
├── scripts/
├── build/
├── dist/
├── Dockerfile
└── docker-compose.yml
```

---

## Design Decisions

- **Runtime detection**: [configManager](../src/renderer/utils/config/configManager.ts) uses preload IPC in Electron and [webApiClient](../src/renderer/utils/api/webApiClient.ts) in the browser. [apiService](../src/renderer/services/apiService.ts) uses `llm:stream` IPC on desktop and `fetch` + SSE to `/api/llm/stream` on web (not a generic `/api/proxy`).
- **Multi-provider LLM**: Vercel AI SDK (`ai` + `@ai-sdk/openai-compatible`) behind [shared/llm/index.js](../src/shared/llm/index.js); details in [LLM integration and provider support](#llm-integration-and-provider-support). **Security** summary in [Security and encryption](#security-and-encryption).
- **Single bundle**: One Webpack entry ([src/renderer/index.tsx](../src/renderer/index.tsx)), one production bundle for Electron and web.
- **Electron security**: Sanitized `config:get`, `config:setAll` does not merge secrets from the renderer, `getSecretsForRequest` only for main-side LLM; see [Security and encryption](#security-and-encryption).
- **Web multi-user**: After migration, **workspace settings** (models, languages, `total_cost`, transform prompts linkage, session fields like `last_used_model`) live in `user_preferences` per `user_id`. **Global** `config.json` keeps **server-global** keys only (`webConfigKeys.js`). **Custom prompts** are scoped with `user_id` where applicable.
- **Authorization**: **Settings → Cost tracking** and **provider keys** in `/api/config` are **admin-only** on web. `GET /api/calls/*` applies **username** filters for non-admins server-side.
- **Execution history**: Optional `keep_execution_history`. Text in `action_content` linked to `api_calls`. History UI via Electron IPC or `GET /api/calls/history`. **Settings → General** vs cost/history deletion semantics: see [docs Settings](https://wsj-br.github.io/transrewrt/docs/settings/). Optional environment `HISTORY_DISABLED` (`true` / `1`, case-insensitive) on the **Electron main process** or **Node server** forces history off and locks the History settings card; omit unless an administrator requires it.
- **Easy vs Advanced**: `mode` in config (`"easy"` default from [config_default.json](../src/config-defaults/config_default.json)); legacy installs without `mode` are normalized to `"easy"` on load. Advanced mode uses `available_models` (may be empty; OpenRouter free model is not forced) and model-list error handling (unavailable-model fallback selects the next listed model). Easy mode resolves `model_ids[provider]` from the presets catalog and does not auto-remove models on 404. The toolbar preset/model menu can switch Easy ↔ Advanced; **Open Settings → Models** appears only in Advanced. The header Help (**?**) links to the product docs; the workspace action bar shows a small app version link to the GitHub Pages site.

### Translate and Rewrite workspaces (rephrase)

Translate and Rewrite share the same refinement UI and version-cap behaviour; only prompts and history types differ.

- **Shared UI**: **Rephrase…** and version selector in [RephraseControls.tsx](../src/renderer/components/workspace/RephraseControls.tsx); word-alternative popover in [WordAlternativesPopover.tsx](../src/renderer/components/WordAlternativesPopover.tsx); hook [useWordAlternatives.ts](../src/renderer/hooks/useWordAlternatives.ts); selection expansion in [textSelectionUtils.ts](../src/renderer/utils/misc/textSelectionUtils.ts). Version state lives in [useProcessing.ts](../src/renderer/hooks/useProcessing.ts). Cap: **5** variants (`MAX_TRANSLATE_VERSIONS` in [translateVersions.ts](../src/renderer/constants/translateVersions.ts); rewrite uses the same limit).
- **Full rephrase**: Appends a new full output until the version cap (disabled at cap). Translate: [translateAlternative](../src/renderer/services/apiService.ts) / prompt `translate_alternative` / history `translate_alternative`. Rewrite: [rewriteAlternative](../src/renderer/services/apiService.ts) / prompt `rewrite_alternative` / history `rewrite_alternative` ([AppContext](../src/renderer/contexts/AppContext.tsx), [prompts.json](../src/config-defaults/prompts.json)).
- **Word alternatives**: Right-click (or **Rephrase…** with a selection) on output text. With no selection, right-click selects the word under the cursor when there is one. Translate: [translateWordAlternatives](../src/renderer/services/apiService.ts) / prompt `translate_word_alternatives`. Rewrite: [rewriteWordAlternatives](../src/renderer/services/apiService.ts) / prompt `rewrite_word_alternatives`. At cap, applying an alternative overwrites version 5 only.
- **Rewrite Changes (diff)**: After a rewrite, the output **Changes** / **Show changes** control is available for **every** rewrite mode (not only Check Spelling & Grammar), toggling a diff between input and output.

---

## Easy mode and presets catalog

### AI experience (Easy vs Advanced)

| Mode | Config `mode` | Toolbar | Settings |
|------|---------------|---------|----------|
| **Easy** (default) | `"easy"` or unset | **Preset** selector (**Free (OpenRouter)**, **Standard**, **Advanced**, **Technical**; provider-dependent) | **General** → **Provider** + presets catalog refresh; **Models** tab shows read-only preset cards (main and fallback per configured provider, with score and price columns) |
| **Advanced** | `"advanced"` | **Model** selector from `available_models` (may be empty) | **Models** tab: one table of all models (checkboxes, sort, filters, **Select from presets**, **Deselect All**) |

Built-in presets in [easy-mode-config/presets.json](../easy-mode-config/presets.json):

| Preset id | Display name | Providers |
|----------|--------------|-----------|
| `free-router` | Free (OpenRouter) | OpenRouter only |
| `standard` | Standard | All cloud engines with `model_ids` |
| `advanced` | Advanced | All cloud engines with `model_ids` |
| `technical` | Technical | All cloud engines with `model_ids` |

In **Easy** mode, each preset row in `presets.json` can define `model_ids` for cloud providers (OpenRouter, OpenAI, Anthropic, Google, DeepSeek, Groq, Mistral, xAI, Cerebras, NVIDIA, Alibaba, apikey.fun, and custom when keyed). The app **omits** presets that have no non-empty `model_ids` entry for the current provider (so **Free (OpenRouter)** appears only when **Provider** is OpenRouter). **Local LLM** does not use presets: the toolbar lists installed local models (`easy_local_llm_model` in user config). Optional per-preset `prompt_hint` is appended to translate/rewrite/transform system prompts. Display names use `translated_name` / `translated_description` for `ui_locale`, then `source_locale`, then `name` / `description`.

Transform prompt editor actions (translate / improve / generate fields) use the same preset selector in Easy mode and the model list in Advanced mode. The toolbar preset/model menu can also switch Easy ↔ Advanced (item above Open Settings).

Web **Provider** options use `configuredEngines` from `GET /api/status` (server env keys), not Electron-only `*_configured` flags.

### Presets catalog file and sync

| Artifact | Role |
|----------|------|
| [easy-mode-config/presets.json](../easy-mode-config/presets.json) | **Canonical** catalog in the repo (`version`, `updated_at`, `presets[]`, per-preset `suggestion`, editor-only `translation_model`, …) |
| User / data `presets.json` | **Runtime** copy beside `config.json` (Electron) or `data/presets.json` (web/Docker) |
| Packaged Electron | `config/presets.json` copied from `easy-mode-config/presets.json` at build ([package.json](../package.json) `extraFiles`) |
| Remote | [shared/presetsCatalog.js](../src/shared/presetsCatalog.js) `PRESETS_REMOTE_URL` → `main` branch `easy-mode-config/presets.json` on GitHub |

**Merge rules** (shared module): do not overwrite local file when local `updated_at` is newer than remote; otherwise prefer newer `updated_at`, then higher semver `version`. A sidecar `.presets-remote-sync.json` stores `last_checked_at` for the **6 hour** throttle.

**Sync behaviour**:

- **Electron**: Remote fetch only while `mode` is Easy (unless forced). Throttled to once per 6 h; **Settings → General** shows catalog `version` / `updated_at` and a **Refresh** button (`presets:updateFromRemote` / `presets:syncState` IPC).
- **Web server**: Bootstraps missing `data/presets.json`, then syncs on startup and every 6 h for **all** users (shared file). Authenticated Easy users can call `POST /api/presets/sync` (skipped when `user_preferences.mode` is Advanced).
- **Docker**: Image includes `easy-mode-config/`; server default path resolves under `/app/easy-mode-config` when `data/presets.json` is absent.

Renderer loads the catalog via `window.electronAPI.readPresets()` or `GET /api/presets` ([presetsManager.ts](../src/renderer/utils/presets/presetsManager.ts), [presets.js](../src/server/routes/presets.js), [presetsIpc.js](../src/main/ipc/presetsIpc.js)).

### Development presets editor

Not shipped in production builds. Maintainers edit the canonical catalog with **`pnpm run presets-editor`** ([presets/presets-editor/README.md](../presets/presets-editor/README.md)): saves `easy-mode-config/presets.json`, mirrors to `data/presets.json` for local web dev, per-provider `model_ids`, a per-preset `suggestion` cost cap, **Test**, **Translate missing**, and **Suggest models**. Suggest models ranks ChrF and Arena with no LLM call. The same ranking runs from `presets/presets-check`. Broader editor notes: [DEVELOPMENT.md](DEVELOPMENT.md#presets-catalog-editor-development).

---

## Config and State

### Electron (desktop)

- **Storage**: One merged `config.json`; provider secrets are **encrypted at rest** when written ([encryption.js](../src/main/encryption.js)). Defaults from [config_default.json](../src/config-defaults/config_default.json) (`mode: "easy"`, `source_locale`, …).
- **Presets catalog**: `presets.json` in the config directory ([getPresetsFilePath](../src/main/configPath.js)); first launch copies or downloads catalog; remote updates when in Easy mode (see [Easy mode and presets catalog](#easy-mode-and-presets-catalog)).
- **State keys** (e.g. `last_used_model`, `easy_provider`, `easy_local_llm_model`, `source_language`) live in the same file as other settings from the app’s perspective; the main process may split persistence as implemented in IPC.

### Web / Docker

- **Global file** (`data/config.json`, e.g. `/app/data/config.json` in Docker): **Server-only** keys - provider secret fields (see [webConfigKeys.js](../src/server/utils/webConfigKeys.js)), `web_session_timeout`, etc. **Not** used for per-user workspace after migration.
- **Shared presets file** (`data/presets.json`): Easy-mode catalog for all web users; server sync from GitHub (see [Presets catalog file and sync](#presets-catalog-file-and-sync)). Per-user `mode`, `easy_provider`, and `easy_local_llm_model` live in `user_preferences`.
- **SQLite** (`transrewrt.db` next to the config file): `user_preferences` JSON per user (merged into `GET /api/config` and updated via `POST /api/config` for non-global keys), `users`, `sessions`, `api_calls`, `action_content`, `custom_prompts`, glossary terms, etc.
- **Legacy `state.json`**: Still managed by [configFile.js](../src/server/utils/configFile.js) for load/save helpers; after the **user_prefs_migrated_from_global** migration it is reset toward defaults while live prefs are in `user_preferences`.
- **UI language**: `ui_locale` is part of merged settings; [i18n.ts](../src/renderer/i18n.ts) and `locales/`. Login may use `localStorage` for locale before session exists.

---

## Settings UI

Implemented in [SettingsPanel.tsx](../src/renderer/components/SettingsPanel.tsx) as horizontal tabs: **General** (behaviour, appearance, **AI experience** Easy/Advanced, **Provider** and presets catalog refresh in Easy mode, execution history), **Models** (always listed; the tab's Easy/Advanced toggle sets `mode`; Easy shows read-only preset cards, Advanced a selectable model table that may have no selected models; free model optional), **Languages**, **Glossary**, **Cost tracking** (web: **admin-only**), **Transform prompts**, **Users** (web: admin), **API** (provider keys / tests; **admin-only** on web, per-provider layout on Electron), **About**. Tab visibility uses `canAccessApiTab`, `canAccessCostTab`, `canAccessUsersTab`, and experience mode (the Models tab is not hidden in Easy; it renders preset cards instead of the model table). The **header** language selector ([HeaderLanguageSelector](../src/renderer/components/HeaderLanguageSelector.tsx)) and Help (**?**) control are outside the panel; language persists `ui_locale`. End-user behaviour is described in the [website Settings docs](https://wsj-br.github.io/transrewrt/docs/settings/).

---

## Native Modules

Native Node addons:

- **better-sqlite3**: Electron [appDb.js](../src/main/appDb.js); web [server/db/appDb.js](../src/server/db/appDb.js) + server routes.
- **argon2**: Web user password hashing.

**ABI alignment**:

- **Electron**: `pnpm install` runs `electron-rebuild` (see [scripts/electron-rebuild.js](../scripts/electron-rebuild.js)) so addons match Electron’s Node (Electron 44 / Node 24).
- **Standalone server** (`pnpm dev:web`, `pnpm serve`): Use **Node 24**; [scripts/node-rebuild.js](../scripts/node-rebuild.js) rebuilds for system Node when starting web dev.

[.nvmrc](../.nvmrc) and [package.json](../package.json) `engines` require Node 24 to match Electron tooling.
