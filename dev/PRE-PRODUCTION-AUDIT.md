# Pre-production audit

Audit date: 2026-12-02  
Scope: production Electron, web/Docker, renderer, shared LLM/database code, persistence, backup/restore, and the executable test surface.  
Release recommendation: **do not promote the web runtime to production until C-01 and C-02 are fixed**. H-01 through H-11 should also be resolved or explicitly risk-accepted before internet exposure.

## Executive summary

The repository has a clear high-level split between a shared React renderer, Electron main process, Express web server, and Node-compatible shared modules. The largest risks are not in model prompting; they are at trust and ownership boundaries:

- A fresh web deployment publishes a known administrator password, exposes whether it is still active, does not enforce the mandatory password change on the server, and has no login throttling.
- Every authenticated web user can invoke destructive usage/history routes that operate on all users' rows.
- Usage/history ownership is stored by mutable username rather than immutable user ID, allowing data to become orphaned or visible to a later account that reuses a name.
- Provider credentials cross into renderer/browser-facing configuration despite the documented main/server-only secret boundary.
- LLM billing and history records are posted separately by the untrusted client after the server has already incurred the provider call, so records can be forged, omitted, or lost.
- Glossary terms are loaded from storage and passed by the workspace, but are dropped by an intermediate positional function signature and never reach the translation prompt.
- External calls lack comprehensive deadlines and admission controls. A public status route performs an upstream provider request on every call.

The existing automated checks pass (`106/106` tests and `tsc --noEmit`), but the tests cover shared model-ranking, pricing, and preset utilities only. There are no executable tests for the authentication, authorization, Express routes, Electron IPC, renderer orchestration, backup/restore, or schema migration paths containing the findings below.

## Architecture and data flow

### Production entry points

- Electron package entry: `package.json` (`main`) -> `dist-main/main.js`, built from `src/main/main.js` by `webpack.main.config.js`.
- Electron preload entry: `src/main/preload.js`, bundled as `dist-main/preload.js`.
- Web/Docker entry: `Dockerfile` -> `node server/index.js`, copied from `src/server/index.js`.
- Local web entry: `pnpm start:server` -> `scripts/check-node-version.js` -> `src/server/index.js`.
- Shared renderer entry: `webpack.config.js` -> `src/renderer/index.tsx` -> `AppRoot` -> `AppProvider` / `App`.
- Shared LLM entry: `src/shared/llm/index.js`, called by both `src/main/ipc/llmIpc.js` and `src/server/routes/apiLlm.js`.
- Shared schema entry: `src/shared/db/appSchema.js`, applied by both `src/main/appDb.js` and `src/server/db/appDb.js`.

### Electron flow

1. `src/main/main.js` loads and decrypts local configuration, opens SQLite, registers `app://`, creates the main/settings windows, and registers IPC handlers.
2. `src/main/preload.js` exposes a broad `window.electronAPI` surface through `contextBridge`.
3. `src/renderer/contexts/AppContext.tsx` loads configuration/presets and exposes translate, rewrite, transform, model, settings, history, and prompt operations.
4. `src/renderer/hooks/useProcessing.ts` controls run/cancel/UI state and calls the context operations.
5. `src/renderer/services/apiService.ts` sends LLM work through `llm:stream`; `src/main/ipc/llmIpc.js` calls `streamCompletion()` in `src/shared/llm/index.js`.
6. The result returns through IPC. The renderer then separately submits cost/history data through `appDb:log` to `src/main/appDb.js`.
7. Configuration/state use JSON files; API keys use `src/main/encryption.js`; usage/history, prompts, and glossary use SQLite.

### Web/Docker flow

1. `src/server/index.js` initializes SQLite/config files, installs the global session middleware, mounts REST/SSE routes, and serves `dist/`.
2. The renderer authenticates through `src/renderer/utils/api/webApiClient.ts`; the session token is stored in the `transrewrt_session` cookie and resolved by `src/server/routes/auth.js`.
3. Per-user preferences come from the `user_preferences` JSON column; global provider configuration comes from `config.json` and environment variables.
4. `apiService._streamChatCompletion()` posts messages to `POST /api/llm/stream`; `src/server/routes/apiLlm.js` calls the shared LLM layer and returns SSE.
5. After the stream completes, `AppContext.tsx` separately posts client-calculated usage/history to `POST /api/calls`.
6. User management, prompts, glossary, dashboards, history, presets, and backup/restore are separate route modules over the same SQLite connection.

### Coupling and abstraction assessment

- No direct circular module dependency was identified in the reviewed production graph.
- Runtime selection is repeated throughout the renderer using `window.electronAPI` checks. Business logic knows both IPC and HTTP transport details instead of depending on a runtime adapter.
- `AppContext.tsx` is both domain service and UI state container. It builds telemetry, performs fallbacks, persists settings, handles authentication, manages models/presets, and updates React state.
- Web and Electron duplicate database handlers, config/state definitions, import behavior, backup behavior, and error handling around shared SQL. They have already drifted; see M-03.
- `src/shared/modelBenchmarks/modelScores.js` imports `src/renderer/locales/ui-languages.json`. `Dockerfile` must copy that renderer file into the server image specifically to satisfy a shared Node module, which is a concrete leaky layer boundary.
- LLM execution and usage persistence are separate client-driven operations. This is the main data-flow integrity flaw described in H-04.

## Critical findings

### C-01 — Fresh web deployments are exposed through public, known administrator credentials

**Area:** Security / authentication

**Paths and symbols**

- `src/server/db/appDb.js:13-42` — `DEFAULT_ADMIN_PASSWORD`, `seedDefaultAdmin()`
- `src/server/routes/auth.js:77-86` — public `first-login-info` and status exceptions
- `src/server/routes/auth.js:161-213` — `POST /auth/login`
- `src/server/routes/auth.js:217-242` — `POST /auth/change-password`
- `src/renderer/constants.ts:2-3` — published default credentials
- `src/renderer/components/LoginPage.tsx:220-229` — displays the credentials when `firstLogin` is true
- `production.yml:7-9` and `docker-compose.yml:5-6` — maps port 5000 on all host interfaces

**Failure scenario**

A new internet-reachable container creates `admin / transrewrt26`. An unauthenticated caller can query `GET /api/auth/first-login-info` to confirm that the account has never logged in, then log in with the credentials shown by the application itself. `must_change_password` is only enforced by the React login flow; the server permits that session to call every admin route before changing the password. There is no rate limit or lockout. The attacker can retrieve backups, replace users/configuration, use paid provider keys, and delete data.

Passwords of one character are accepted, so the forced-change flow does not establish a meaningful credential even when followed.

**Recommended fix**

- Remove the compiled-in password and public credential display.
- Require an explicit bootstrap secret through a Docker secret/file, or generate a high-entropy one-time setup token and emit it once to an administrator-only channel.
- Add server middleware that restricts `must_change_password` sessions to `auth/check`, `change-password`, and `logout`.
- Enforce a strong server-side password policy and revoke all other sessions after any password change.
- Add per-IP and per-account login throttling with bounded backoff; do not trust `X-Forwarded-For` unless Express proxy trust is explicitly configured.
- Make setup state non-enumerable to unauthenticated callers.

**Acceptance tests for an implementation agent**

- A fresh deployment cannot authenticate with any repository-known credential.
- A session marked `must_change_password` receives `403` from config, backup, users, LLM, calls, prompts, and glossary routes.
- Repeated failed logins are throttled.
- Password change rotates/revokes sessions and rejects weak passwords.

### C-02 — Any authenticated user can delete every user's usage and execution history

**Area:** Security / authorization / data integrity

**Paths and symbols**

- `src/server/routes/calls.js:311-326` — `POST /calls/delete-by-model`
- `src/server/routes/calls.js:329-348` — `DELETE /calls`
- `src/server/routes/calls.js:350-370` — `DELETE /calls/history`
- `src/shared/db/appSchema.js:308-315` — global delete SQL
- `src/renderer/components/SettingsGeneralTab.tsx:143-171` — an ordinary user's history-disable flow invokes the global history delete
- `src/renderer/utils/api/webApiClient.ts:507-588` — exposes all three destructive calls without an admin distinction

**Failure scenario**

The read routes scope non-admin queries by username, but the destructive routes do not use `req.authSession` at all. Any signed-in non-admin can directly delete all `api_calls`, all `action_content`, or all records for a chosen model. A normal user can also trigger global history deletion through the legitimate “disable history” UI. Foreign-key cascade then removes linked content when calls are deleted.

**Recommended fix**

- Add immutable `user_id` ownership to `api_calls` and scope every non-admin mutation with it.
- Decide whether global deletion is an admin-only operation. If retained, place it behind explicit `requireAdmin` middleware and use distinct route names from self-service deletion.
- Make self-service history deletion execute `DELETE ... WHERE user_id = ?`.
- Add route-level authorization tests covering user A, user B, and admin for every destructive endpoint.

**Acceptance tests for an implementation agent**

- User A cannot delete or alter user B's usage/history by any route or query/body combination.
- Disabling history only removes User A's content.
- Admin global deletion requires an explicit admin-only endpoint.

## High findings

### H-01 — Usage/history ownership by mutable username permits cross-account disclosure

**Area:** Security / authorization / data integrity

**Paths and symbols**

- `src/shared/db/appSchema.js:13-35` — `api_calls.username` with no user foreign key
- `src/shared/db/appSchema.js:219-250` — username-based query filters
- `src/server/routes/calls.js:23-35` — session username used as ownership filter
- `src/server/routes/users.js:100-136` — username can be changed
- `src/server/routes/users.js:179-196` — user deletion does not delete or reassign `api_calls`

**Failure scenario**

Renaming a user immediately hides that user's old history from them. Deleting the account leaves all usage and text content behind. A later account created with the old username inherits access to those rows, including input/output execution history. Admin summaries also retain misleading ownership.

**Recommended fix**

- Add `user_id TEXT REFERENCES users(id)` to `api_calls`; derive display username with a join or preserve a snapshot column separately.
- Backfill IDs conservatively and quarantine ambiguous legacy names.
- Scope all read/write/delete operations by `user_id`.
- Define deletion policy (`CASCADE`, anonymize, or retain with a tombstoned owner) explicitly.

### H-02 — Provider secrets cross renderer/browser trust boundaries

**Area:** Security / secret handling / leaky abstraction

**Paths and symbols**

- `src/main/ipc/configIpc.js:142-146` — `config:getSecretsForRequest` returns all merged provider secrets
- `src/main/preload.js:42-49` — exposes that handler to renderer JavaScript
- `src/renderer/services/apiService.ts:226-252` — renderer fetches the OpenRouter key to query generation usage
- `src/server/routes/config.js:38-49` — admin `GET /api/config` merges raw file-backed server-global values
- `src/server/utils/webConfigKeys.js:33-43` — `pickServerGlobalEntries()` returns values, not configured flags
- `dev/SYSTEM-OVERVIEW.md:85-90,130-145` — states that renderer/browser does not receive provider keys

**Failure scenario**

An Electron renderer compromise can read every provider key, not just perform an allowed LLM operation. A web admin page receives file-backed provider key values in normal configuration JSON. This expands any renderer XSS, malicious extension, navigation mistake, or diagnostic logging bug into provider-account compromise and contradicts the documented security boundary.

**Recommended fix**

- Delete `getSecretsForRequest` from preload and renderer typings.
- Move generation-usage lookup to a narrowly scoped main-process IPC handler that accepts only a validated generation ID.
- Return only `*_configured` flags from web config; use write-only secret update endpoints that preserve an existing secret when the field is blank.
- Add tests that inspect every config/IPC response and assert that known sentinel secrets never cross the boundary.

### H-03 — LLM and health endpoints have no effective admission control or complete deadline policy

**Area:** Security / reliability / cost control

**Paths and symbols**

- `src/server/index.js:163` — global JSON limit is 10 MiB
- `src/server/routes/auth.js:77-86` — `/status` is unauthenticated
- `src/server/routes/status.js:40-99` — each status request calls OpenRouter
- `src/server/routes/apiLlm.js:102-171` — no request size/token quota, concurrency limit, or server deadline
- `src/shared/llm/index.js:351-418` — provider tests have no timeout
- `src/shared/llm/index.js:578-589` — model catalog fetches have no timeout
- `src/shared/llm/index.js:767-779` — generation usage fetch has no timeout
- `src/shared/llm/index.js:1023-1173` — stream lifetime depends only on client cancellation/disconnect
- `src/server/routes/presets.js:45-53` — remote preset fetch has no timeout

**Failure scenario**

An unauthenticated caller can repeatedly hit `/api/status`, causing one outbound provider request and one synchronous log write per hit. A compromised normal account can open many simultaneous LLM streams or submit very large message bodies against server-owned paid credentials. A provider that accepts a connection but stalls can retain sockets, request objects, and stream state indefinitely. This can exhaust memory/file descriptors, block shutdown, and create uncontrolled provider spend.

**Recommended fix**

- Make health cheap and local; cache provider health separately behind admin authentication.
- Add layered limits: login/status/general API rate limits, per-user LLM rate and concurrency limits, request/message character limits, and optional spend/token quotas.
- Apply explicit connect/header/overall/idle deadlines to every upstream request. Compose the client abort signal with a server deadline.
- Retry only bounded, idempotent catalog/status calls with jitter; do not automatically retry billed generation after ambiguous completion.
- Return `429`/`503` with retry metadata and instrument active streams.

### H-04 — Cost and history records are client-authored, forgeable, and non-atomic with the provider call

**Area:** Data integrity / architecture

**Paths and symbols**

- `src/renderer/contexts/AppContext.tsx:459-1577` — repeated `finalize*` blocks calculate and submit telemetry after each action
- `src/renderer/hooks/useCostTracking.ts:20-28` — separately accumulates cost in `settings.total_cost`
- `src/server/routes/apiLlm.js:102-171` — performs the billable stream but persists no call record
- `src/server/routes/calls.js:38-99` — trusts client timestamp, model, type, tokens, duration, cost, TPS, text statistics, and output text
- `src/renderer/utils/api/webApiClient.ts:328-342` — logging is a separate best-effort request and errors are swallowed

**Failure scenario**

A client can submit negative/fabricated costs, arbitrary timestamps and token counts, or text that was never generated. Conversely, closing a tab after the LLM stream but before `POST /api/calls` leaves real provider spend unrecorded. Network failure is silently ignored. The independently persisted `settings.total_cost` can succeed when the database write fails (or vice versa), so workspace/settings totals and dashboard `SUM(cost)` can disagree. Admin cost dashboards therefore cannot be treated as billing or audit data.

**Recommended fix**

- Create the call record server-side when the stream starts, keyed by immutable `user_id` and a server-generated request ID.
- Finalize usage/cost/status in the LLM route when the stream completes or aborts; persist partial/error state explicitly.
- Treat client-computed text statistics as optional presentation metadata, or recompute them server-side.
- Use a transaction for call metadata and history content.
- Keep Electron and web behavior behind a shared call-recorder service rather than duplicating renderer finalizers.

### H-05 — Config persistence can report success after failure and uses crash-unsafe file replacement

**Area:** Reliability / data integrity

**Paths and symbols**

- `src/server/utils/configFile.js:102-140,211-233,270-330` — direct in-place JSON writes
- `src/server/routes/config.js:82-95` — ignores the boolean result of `writeConfig()`
- `src/main/main.js:202-227,251-270` — direct in-place writes
- `src/main/ipc/configIpc.js:80-103` — updates in-memory cache before checking persistence
- `src/main/ipc/configIpc.js:106-139` — `config:setAll` returns `true` even when one or both saves fail
- `src/server/utils/configBackupOps.js:365-378` — commits DB restore before config/state/key writes and does not check writer return values
- `src/main/configBackupIpc.js:186-233` — same DB-then-files split for Electron restore

**Failure scenario**

Disk-full, permission, process-crash, or power-loss conditions can truncate JSON or leave memory, SQLite, config, state, and encryption key at different restore versions. The API/UI may report success. On restart, parsing falls back to empty/default configuration, potentially losing provider settings or making encrypted keys undecryptable.

**Recommended fix**

- Implement one atomic JSON writer: write a same-directory temporary file, flush, set restrictive permissions, rename, and optionally fsync the directory.
- Do not mutate caches until persistence succeeds; propagate typed errors to the renderer/client.
- Stage and validate all backup artifacts first. Keep recoverable pre-restore copies and use an explicit restore journal/version marker to reconcile DB and files.
- Treat a `false` writer result as restore failure.
- Add fault-injection tests for write failure between every restore phase.

### H-06 — Destructive migrations and replace imports are not transaction-safe

**Area:** Data integrity / reliability

**Paths and symbols**

- `src/shared/db/appSchema.js:46-82` — `migrateActionContentForeignKey()` deletes/rebuilds/drops without a transaction
- `src/shared/db/appSchema.js:85-147` — multi-step column migrations are unversioned and independently applied
- `src/shared/db/appSchema.js:150-192` — custom-prompt table rebuild is not transaction-wrapped
- `src/server/routes/customPrompts.js:138-197` — replace import deletes first, then inserts row-by-row without a transaction
- `src/main/appDb.js:450-489` — Electron has the same replace-import behavior

**Failure scenario**

A crash or malformed row during migration/import can leave a partially rebuilt schema or erase the user's existing prompts before the import fails. Startup then repeatedly attempts heuristic migrations with no schema-version record.

**Recommended fix**

- Introduce ordered, idempotent schema versions in a migration table.
- Run each compatible migration in an immediate transaction; for rebuilds, validate the new table and row counts before swapping.
- Wrap replace/merge imports in a transaction and validate the complete payload before deletion.
- Back up the database before destructive startup migrations and test migration from every supported historical schema.

### H-07 — Configuration backups expose provider credentials and authentication material

**Area:** Security / secret handling

**Paths and symbols**

- `src/server/utils/configBackupOps.js:164-179` — `mergeKeys()` copies environment provider keys into `files/config.json`
- `src/server/utils/configBackupOps.js:186-197` — adds `transrewrt.key`, password hashes, and preferences
- `src/main/configBackupIpc.js:74-87` — exports encrypted config and the decryption key in the same archive
- `src/server/routes/configBackup.js:33-67` — downloads the unencrypted ZIP to the browser
- `src/renderer/components/SettingsGeneralTab.tsx:197-257,717-803` — backup UI does not distinguish a secrets export

**Failure scenario**

A normal “Backup configuration” action produces an unencrypted portable archive containing plaintext environment-derived provider keys on web, or encrypted keys plus their decryption key on Electron. Web backups also contain password hashes. Copies left in browser downloads, cloud-synced folders, tickets, or shared storage enable offline credential theft and password cracking.

**Recommended fix**

- Exclude provider secrets, encryption keys, session data, and password hashes from the default portable backup.
- Split “preferences backup” from an explicit disaster-recovery export.
- If full recovery is required, encrypt the archive with a user-supplied passphrase using an authenticated, memory-hard envelope and never include the wrapping key in the archive.
- Display a clear content/sensitivity warning and add automated assertions over ZIP entry contents.

### H-08 — Session cookies are never marked `Secure`

**Area:** Security / session transport

**Paths and symbols**

- `src/server/routes/auth.js:68-71,109-113,120-124,200-204,253-258` — every session cookie omits `Secure`
- `production.yml:7-9` and `docker-compose.yml:5-6` — host-publishes plain HTTP port 5000
- `dev/SYSTEM-OVERVIEW.md:140-145` — production guidance assumes HTTPS but code does not enforce it

**Failure scenario**

Even when an HTTPS reverse proxy is used, the browser considers the cookie eligible for plain HTTP to the same host. If port 5000 or another HTTP route is reachable, the session token can traverse an unencrypted connection and be stolen. The supplied production Compose file exposes that HTTP listener on all interfaces.

**Recommended fix**

- Add explicit production origin/proxy configuration, set trusted proxy hops, and issue `Secure; HttpOnly; SameSite=Strict` cookies in production.
- Fail startup for an unsafe production session configuration, or bind the application listener to loopback/internal networking by default.
- Add HSTS and baseline security headers at the trusted TLS boundary.

### H-09 — Electron's renderer capability surface has excessive blast radius

**Area:** Security / Electron isolation

**Paths and symbols**

- `src/main/main.js:430-447,528-540` — windows have preload capabilities but no navigation/window-open policy
- `src/main/main.js:631-635` — `shell.openExternal()` accepts any scheme
- `src/main/ipc/configIpc.js:167-176` — renderer-controlled filename can traverse outside `userData`
- `src/main/preload.js:42-120` — broad config, database, backup, filesystem, shell, clipboard, and secret capabilities
- `src/renderer/index.html:4-8` — production CSP permits inline scripts and outbound connections to any origin

**Failure scenario**

If the renderer is navigated to untrusted content or compromised, the attacker inherits high-impact preload capabilities: provider secrets, arbitrary external protocol launch, database deletion, backup import/export, and `../` debug-file writes outside the intended directory. Current call sites mostly use constants, but the main-process boundary does not enforce that assumption.

**Recommended fix**

- Deny in-window navigation away from the expected `app://` origin and install a `setWindowOpenHandler` policy.
- Allowlist `https:` destinations (and preferably approved hosts) before `shell.openExternal`.
- Replace generic filename writes with fixed operation-specific handlers; resolve and verify paths stay below `userData`.
- Minimize preload methods and validate sender frame URL, argument schemas, size, and authorization in every privileged handler.

### H-10 — Glossary terms are silently dropped before translation

**Area:** Reliability / functional data flow / fragile interface

**Paths and symbols**

- `src/renderer/components/App.tsx:223-227,333-358` — loads glossary terms and passes them to `useProcessing`
- `src/renderer/hooks/useProcessing.ts:195-204` — passes `glossaryTerms` as an extra positional argument to `translate`
- `src/renderer/contexts/AppContext.tsx:458-459` — `translate()` accepts only five arguments
- `src/renderer/contexts/AppContext.tsx:530-537` — calls `apiService.translate()` without glossary terms
- `src/renderer/services/apiService.ts:36-58,526-529` — only this final layer knows how to add glossary mappings to the prompt

**Failure scenario**

Users enable the glossary and the application successfully reads their language-pair mappings, but JavaScript silently ignores the extra argument at the `AppContext.translate` boundary. The LLM prompt never contains the glossary. This is a production feature failure with no error or warning, so users can trust terminology enforcement that did not occur.

**Recommended fix**

- Replace the positional action signatures with typed request objects (`TranslateRequest`, `RewriteRequest`, and `TransformRequest`).
- Carry `glossaryTerms` through primary and fallback model attempts.
- Add a unit test that asserts selected language-pair terms reach `buildTranslatePrompt()`, plus an integration test covering the enabled/disabled setting.

### H-11 — Encryption failure can persist plaintext API keys

**Area:** Security / secret handling / data integrity

**Paths and symbols**

- `src/main/encryption.js:14-27` — accepts weak/ambiguous legacy key-file shapes
- `src/main/encryption.js:38-54` — decryption failures silently return an empty string
- `src/main/encryption.js:57-71` — encryption failures return the original plaintext
- `src/main/main.js:202-227` — writes the returned value directly into `config.json`
- `src/main/encryption.js:34-36,73-108` — unused legacy key-seed cryptographic surface

**Failure scenario**

If key loading or cipher initialization fails, `encryptApiKey()` returns the unencrypted provider key and `saveConfigToFile()` persists it as though encryption succeeded. Corrupt key material instead turns configured credentials into empty strings at load time. AES-CBC also provides no authentication, so corruption/tampering is only detected indirectly during finalization.

**Recommended fix**

- Fail closed: abort the config write if any secret cannot be encrypted.
- Use an authenticated construction such as AES-256-GCM with an explicit format/version and strict key-file permissions.
- Validate the key file exactly; do not interpret arbitrary short UTF-8/hex content.
- Remove key-seed helpers or isolate them in a one-time legacy migration.
- Add round-trip, corruption, wrong-key, permission, and forced-encryption-failure tests that assert plaintext never reaches disk.

## Medium findings

### M-01 — System-boundary validation is inconsistent and too permissive

**Area:** Data integrity / reliability

**Paths and symbols**

- `src/server/routes/apiLlm.js:102-121` — validates only model ID presence and non-empty messages array
- `src/server/routes/calls.js:44-95` — accepts unbounded/coerced telemetry fields
- `src/server/routes/config.js:62-78` — accepts arbitrary preference keys and values
- `src/server/routes/customPrompts.js:37-197` — permits empty names/roles and unbounded imported values
- `src/server/routes/glossary.js:48-166` — create/update permits empty fields while import applies different rules
- `src/server/routes/users.js:53-96,139-161` and `src/server/routes/auth.js:217-242` — one-character passwords are valid

**Failure scenario**

Malformed or oversized values reach the SDK, JSON preference blob, and SQLite. Different create/import paths produce different invariants. Invalid metrics can poison dashboards or turn a recoverable client error into a `500`.

**Recommended fix**

Define shared schemas for every HTTP/IPC boundary, reject unknown keys where practical, bound string/array sizes and numeric ranges, normalize timestamps server-side, and return stable `400` problem responses. Use the same schemas in renderer forms for early feedback, but keep server/main validation authoritative.

### M-02 — Synchronous, unbounded request logging can block the event loop and fill the data volume

**Area:** Reliability / resource management

**Paths and symbols**

- `src/server/index.js:165-177` — logs every completed API request
- `src/server/logger.js:10-30` — `appendFileSync()` with no rotation, retention, or backpressure

**Failure scenario**

Traffic or an attack on public endpoints performs a blocking filesystem write per request. `server.log` grows indefinitely in the persistent data volume; disk exhaustion then causes config/database failures and amplifies H-05.

**Recommended fix**

Use an asynchronous structured logger with bounded buffering and rotation/retention, or log to stdout for container collection. Add request IDs and redact query values/error details that may contain sensitive data.

### M-03 — Duplicated runtime implementations have already drifted

**Area:** Maintainability / leaky abstractions

**Paths and symbols**

- `src/main/main.js:61-92` vs `src/server/utils/configFile.js:9-43` — different `STATE_KEYS` / `DEFAULT_STATE` sets
- `src/main/appDb.js` vs `src/server/routes/calls.js`, `customPrompts.js`, and `glossary.js` — duplicated query orchestration and import logic
- `src/main/configBackupIpc.js` vs `src/server/utils/configBackupOps.js` — duplicated backup formats/restores
- `src/renderer/services/apiService.ts` and `src/renderer/utils/api/webApiClient.ts` — transport and runtime branching exposed to domain callers
- `src/shared/modelBenchmarks/modelScores.js:16` and `Dockerfile:63-66` — shared/server code depends on a renderer locale asset

**Failure scenario**

`transform_prompt` and `web_view` are state keys on web but not Electron; `all_calls_page_size` is state on Electron but not web. Backup/config placement and persistence behavior therefore differ by runtime. Future fixes to one handler are likely to miss its parallel implementation.

**Recommended fix**

- Create shared config-key metadata with scope, secrecy, defaults, and validation.
- Extract runtime-neutral repositories/services for call logging, prompts, glossary, and backup manifests; keep IPC/Express as thin adapters.
- Move locale metadata needed by Node into a truly shared package/data location.
- Add contract tests that execute the same behavior suite against Electron and web adapters.

### M-04 — Backup and user deletion leave glossary data outside lifecycle management

**Area:** Data integrity / retention

**Paths and symbols**

- `src/shared/db/appSchema.js:196-208` — `glossary_terms.user_id` has no foreign key
- `src/server/routes/users.js:179-196` — user deletion omits glossary rows
- `src/server/utils/configBackupOps.js:153-222` — web backup omits glossary data
- `src/main/configBackupIpc.js:68-123` — Electron backup omits glossary data

**Failure scenario**

Deleted users leave orphaned glossary rows indefinitely. A backup/restore or runtime migration does not preserve glossary entries, so users can believe configuration recovery succeeded while losing terminology data.

**Recommended fix**

Add a user foreign key with an explicit delete policy, include glossary rows and a manifest count/checksum in backups, and test web-to-web, Electron-to-Electron, and cross-runtime restore.

### M-05 — The production dependency graph contains a current Windows command-injection advisory

**Area:** Security / dependencies

**Paths and symbols**

- `package.json:256-258` — production `argon2` dependency
- `pnpm-lock.yaml:2889-2894,8319-8324` — `argon2 -> cross-env@10.1.0 -> cross-spawn@7.0.6`
- `.github/workflows/pnpm-audit.yml:27-29` — audit failure is ignored

**Failure scenario**

`pnpm audit --prod` reports GHSA-ghv9-86vm-4v8m / CVE-2026-137199. `cross-spawn@7.0.6` is vulnerable to command injection on Windows when an application passes untrusted arguments to a batch file. No reviewed production request path currently invokes this transitive build/tooling package, so practical exposure is lower than the advisory's Critical rating, but packaged Windows artifacts still carry the affected dependency and the audit gate is red.

**Recommended fix**

Override `cross-spawn` to `>=7.1.0` in `pnpm-workspace.yaml`, run `pnpm install`, and verify Argon2 installation/package flows on Windows. Change CI so unresolved high/critical production advisories fail or create a tracked, expiring exception rather than `|| true`.

Reference: <https://github.com/advisories/GHSA-ghv9-86vm-4v8m>

### M-06 — High-risk paths have no automated regression coverage

**Area:** Reliability / maintainability

**Paths and symbols**

- `package.json:18-21` — test script includes only shared LLM/model-benchmark and preset tests
- `.github/workflows/ci.yml:10-31` — CI runs lint/typecheck but never `pnpm test`
- Existing `*.test.js` files — no server, main, renderer, route, IPC, auth, database migration, or backup suites
- `src/server/routes/*.js`, `src/main/**/*.js`, `src/renderer/contexts/AppContext.tsx`, `src/renderer/hooks/useProcessing.ts` — zero direct executable test coverage found

**Failure scenario**

Authorization regressions such as C-02 and schema/restore failures can ship while all 106 tests pass. The current green suite gives little evidence about production user isolation or recovery.

**Recommended fix**

Prioritize tests by risk:

1. Add `pnpm test` as a required CI job.
2. Auth bootstrap, forced password change, throttling, cookie flags, and session revocation.
3. Two-user/admin authorization matrix for all calls/history/config/users/backup routes.
4. Server-side call recording under success, abort, disconnect, provider error, and process restart.
5. Historical-schema migrations and backup restore fault injection.
6. Electron sender/origin/argument validation and secret non-disclosure.
7. Renderer adapter contracts and one end-to-end translate/rewrite/transform smoke path per runtime.

### M-07 — Oversized orchestration modules and duplicated finalizers make correctness changes fragile

**Area:** Maintainability / duplicated business logic

**Paths and symbols**

- `src/renderer/contexts/AppContext.tsx` — approximately 1,810 lines
- `src/renderer/hooks/useProcessing.ts` — approximately 1,080 lines
- `src/renderer/components/App.tsx` — approximately 1,040 lines
- `src/renderer/services/apiService.ts` — approximately 1,120 lines
- `src/shared/llm/index.js` — approximately 1,205 lines
- `src/renderer/contexts/AppContext.tsx:459-1577` — repeated cost, history, fallback, and error finalization for action variants

**Failure scenario**

A change to usage calculation, fallback semantics, cancellation, history retention, or error handling must be repeated across many action-specific branches. Divergence is already visible in which fields each action logs. Reviewers cannot establish invariants locally, increasing regression risk in the most expensive workflow.

**Recommended fix**

Extract a typed action runner with a common result/finalization pipeline, a server/main call recorder, runtime transport interfaces, and small mode-specific prompt builders. Split model/preset/session/config concerns out of `AppContext`.

### M-08 — Confirmed dead compatibility surfaces obscure the active architecture

**Area:** Maintainability / dead code

**Paths and symbols**

- `src/renderer/services/apiService.ts:220-222` — unreferenced legacy `setBaseUrl()` no-op
- `src/renderer/utils/presets/presetsManager.ts:135-138` — unreferenced deprecated `updatePresetsFromRemoteElectron()`
- `src/main/encryption.js:33-36,73-108` — legacy key-seed helpers have no production caller found
- `src/renderer/components/LoginModal.tsx:12-194` — no importer; the live web flow uses `LoginPage`
- `src/shared/llm/index.js:482-487,744-762` — unreferenced `buildConfig()` and `ensureCatalogForEngine()`
- `src/renderer/hooks/useCostTracking.ts:15-18` — `logApiCall()` is an empty stub while callers still invoke it

**Failure scenario**

These APIs suggest supported paths that no longer exist and make security-sensitive code harder to inventory. Future agents can accidentally build against obsolete behavior or preserve unnecessary cryptographic surface.

**Recommended fix**

Remove unreferenced exports after confirming no external/plugin API contract depends on them. If legacy key-seed decryption is still required for migration, isolate it in a versioned one-time migration with a deletion date and tests rather than keeping generic encrypt/decrypt APIs.

### M-09 — Provider error classification can remove healthy models

**Area:** Reliability / data integrity

**Paths and symbols**

- `src/renderer/hooks/useModelManagement.ts:20-46` — treats every HTTP `400` as an unavailable model and removes it
- `src/renderer/contexts/AppContext.tsx:540-1570` — action/fallback paths repeatedly apply that classifier

**Failure scenario**

A provider can return `400` for an oversized prompt, unsupported temperature, malformed content, or account policy. The application interprets all such failures as “model gone,” removes a valid model from `available_models`, changes the user's selection, and persists the mutation.

**Recommended fix**

Only mutate the model list for an explicit provider “model not found/retired” classification (normally `404` or a narrow provider code). Preserve the model for all other `4xx` failures and surface an actionable request/configuration error. Add table-driven tests for temperature, size, auth/policy, malformed request, and true missing-model responses.

### M-10 — Provider validation and cost semantics can disagree with live execution

**Area:** Reliability / billing integrity / cross-provider drift

**Paths and symbols**

- `src/shared/llm/index.js:318-322` — Google credential test uses the native `v1beta/models?key=` API
- `src/shared/llm/index.js:60-72,578-589` — Google catalog/stream uses the OpenAI-compatible endpoint and Bearer authentication
- `src/shared/llm/index.js:1142-1156` — OpenRouter cost is marked known even when metadata and generation lookup yield no cost
- `src/renderer/services/apiService.ts:421-423,501-502` — web fallback can observe synthesized SSE IDs rather than a real provider generation ID

**Failure scenario**

Settings can report a valid Google credential even though the actual catalog/stream transport fails, or reject a credential the live path could use. For OpenRouter, an unavailable cost becomes `$0` with `cost_known: true`, causing dashboards to label unknown spend as free.

**Recommended fix**

- Test each provider through the same base URL, headers, and transport used by model listing/streaming.
- Use table-driven provider-contract tests for every `ENGINE_IDS` member.
- Mark cost known only when provider metadata or a real generation lookup succeeds; propagate the actual generation ID through SSE.

### M-11 — Container and config-path defaults broaden operational failure impact

**Area:** Security / reliability / deployment

**Paths and symbols**

- `Dockerfile:45-103` — production image defines no non-root `USER`
- `src/main/configPath.js:11-64` — Electron scans multiple working-directory, home, executable, and repository config locations

**Failure scenario**

A server compromise runs as root inside the container and can fully control the mounted data volume and environment-backed credentials. On Electron, launching from a different working directory can select a different existing/writable config and key directory, appearing to lose settings or making encrypted keys undecryptable.

**Recommended fix**

- Run the container as a dedicated unprivileged user, own only `/app/data`, drop capabilities, and prefer a read-only root filesystem.
- Make Electron `app.getPath("userData")` the single default and support portable mode only through one explicit, validated override.
- Add deployment and path-resolution tests.

### M-12 — Full-snapshot settings writes can overwrite concurrent updates

**Area:** Reliability / data integrity / cross-window coordination

**Paths and symbols**

- `src/renderer/utils/config/configManager.ts:99-105,120-127` — a single-key web change posts the complete local config snapshot
- `src/server/routes/config.js:68-93` — merges every posted key without a revision check
- `src/main/ipc/configIpc.js:56-59,83-102` — Electron main broadcasts after a successful write
- `src/renderer/contexts/AppContext.tsx:230-255,349-366` — renderer reloads on that broadcast and then sends a second notification

**Failure scenario**

Two tabs/windows for the same account can each hold an old settings snapshot. Changing one field in the stale tab posts all stale keys and overwrites newer changes from the other tab. Electron performs redundant notification/reload cycles, and asynchronous reload completion can temporarily regress rendered state.

**Recommended fix**

- Expose PATCH-style single/multi-key operations with an explicit allowlist.
- Add a monotonically increasing preference revision and reject or reconcile stale updates.
- Make main/server the only settings-update broadcaster; remove the renderer's duplicate notification.
- Test concurrent updates from two clients and out-of-order responses.

## Remediation sequence for future agents

1. **Web containment:** fix C-01 and C-02; bind production HTTP safely; add auth/authorization integration tests.
2. **Identity migration:** introduce `user_id` ownership for calls/history and migrate legacy username rows (H-01).
3. **Restore feature correctness:** repair glossary propagation with typed action DTOs and narrow model/provider error semantics (H-10/M-09/M-10).
4. **Move trust server-side:** record LLM calls and usage in the server/main process; add request limits, concurrency controls, and deadlines (H-03/H-04).
5. **Restore the secret boundary:** remove renderer secret access, fail encryption closed, and redesign backups (H-02/H-07/H-09/H-11).
6. **Harden persistence:** atomic file writes, versioned transactional migrations, and recoverable backup restore (H-05/H-06).
7. **Consolidate adapters:** shared schemas/config metadata/repositories, revisioned settings updates, then split the large renderer orchestration modules (M-01/M-03/M-07/M-12).
8. **Close remaining operational gaps:** async bounded logging, glossary lifecycle, non-root container, dependency override, and CI test/audit enforcement.

## Verification performed

- Static review of production entry points, routes, IPC/preload surfaces, renderer orchestration, shared LLM/schema code, persistence, backup/restore, Docker files, and test inventory.
- `pnpm test`: 106 passed, 0 failed.
- `pnpm run typecheck`: passed.
- `pnpm audit --prod`: failed with one advisory, GHSA-ghv9-86vm-4v8m through `argon2 -> cross-env -> cross-spawn@7.0.6`.
- Repository remained clean before creating this report; no application source or configuration was modified.

