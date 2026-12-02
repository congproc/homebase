# Homebase 2.0 — Foundation plan (Stages 1–2)

**Spec:** `docs/HOMEBASE-2.0-HANDOFF.md` (binding authority).
**Branch:** `hb2/foundation`, cut from `main` at v1.17.0 (`d8af39c`).
**Scope:** Delivery-order items 1 and 2: threat model, API contract, host identity, access hardening, versioned API, roles and audit, integration reliability. Stages 3–5 (multi-host UI, PWA, TrueNAS, Apple) get their own plans after this lands.

## Global Constraints

- Preserve every existing `/api/*` endpoint byte-for-byte in behaviour, plus standalone mode, the root helper, the install/upgrade workflow and branding.
- Zero new npm runtime dependencies. Server code is plain ESM `.mjs` on Node ≥ 22.13 using built-ins only. Tests use `node:test` + `node:assert/strict` in `tests/*.test.mjs`.
- `npm test`, `npm run typecheck`, `npm run lint` and `npm run build` must pass at the end of every task.
- The agent still listens on `127.0.0.1` only. No public listener, Funnel or port forwarding.
- Fail closed: any access check that cannot be proven passes is a denial.
- State files live under `~/.local/state/homebase/` (existing convention), are written atomically (temp file + `rename`) and have mode `0600` (directory `0700`).
- Never log, return, export or cache secrets (passwords, tokens, OAuth credentials, Tapo credentials).
- Follow the existing code style: compact functions, factories `createX({...deps})` with injectable dependencies for testing, one responsibility per module.
- Do not change live system state (no `tailscale serve`, `systemctl` or `sudo` runs) during development or tests.

## Task 1: Threat model

**Files:** create `docs/THREAT-MODEL.md`.

Write a concise threat model (target 150–250 lines of Markdown) for Homebase 2.0 as the spec describes it, grounded in the actual code (`server/access.mjs`, `server/index.mjs`, `server/sudo.mjs`, `server/machine.mjs`, `system/homebase-power`, `install.sh`).

Required sections:
1. **Assets:** host control (power, services, docker, tmux, deletion), secrets kept on the host (AI OAuth files, Tapo credentials, the Linux password used for confirmation), privacy data (paths, processes, logs).
2. **Actors and trust boundaries:** owner browser via Tailscale Serve; local same-UID processes; other local UIDs; root-owned processes and containers (including `--network host` containers); other tailnet users and shared devices; cross-origin web pages in the owner's browser; future paired clients (PWA, native) and other Homebase hosts.
3. **Threat table:** columns `ID | Threat | Current state (cite file:line) | Mitigation in this plan | Test`. It must include at least:
   - **T-01:** forged `Tailscale-User-Login` over loopback TCP by any root process (uid 0) or a host-network container. Today it is accepted at `server/access.mjs:46`. Mitigation: Task 3. A same-UID process can also forge it; record that same-UID is treated as owner-equivalent, with a rationale.
   - **T-02:** DNS rebinding / unexpected Host header.
   - **T-03:** cross-origin request forgery (Origin check + per-process token).
   - **T-04:** cross-host token replay in a multi-host fleet (Task 5: `X-Homebase-Host`).
   - **T-05:** privilege escalation via an over-broad role (Task 6).
   - **T-06:** secret leakage through API responses, logs, audit, exports or offline caches.
   - **T-07:** root-helper abuse (allowlisted operations only).
   - **T-08:** identity spoofing or duplicated hosts after cloning a disk image (Task 2).
   - **T-09:** compromised or misbehaving external provider (schema change, slow responses, rate limits) degrading the agent (Tasks 7–8).
   - **T-10:** stale offline data being mistaken for live data or used to act (future PWA; listed for Stage 3).
4. **Out of scope / accepted risks** (e.g. a compromised tailnet account; root on the host).
5. **Security test matrix:** every threat ID mapped to a test file name. Tests that land in later tasks are named as planned (e.g. `tests/access.test.mjs`, `tests/authz.test.mjs`).

No code changes. Commit message: `docs: add Homebase 2.0 threat model`.

## Task 2: Persistent host identity

**Files:** create `server/identity.mjs`, `tests/identity.test.mjs`.

API:
```js
export async function loadIdentity({stateDir = path.join(os.homedir(), '.local/state/homebase'), machineIdPath = '/etc/machine-id', hostname = os.hostname(), displayName, now = Date.now} = {})
// → {hostId, displayName, createdAt, warnings: string[]}
```
- File: `${stateDir}/identity.json` = `{"version":1,"hostId":"<uuid v4>","createdAt":<ms>,"machine":"<hex16>"}`.
- `hostId` comes from `crypto.randomUUID()`. `machine` is the first 16 hex chars of `sha256(machineId + ':' + hostId)`, so the raw machine-id is never stored. If `machineIdPath` can't be read, `machine` is `null` and the warning is skipped.
- First run: create the dir (`0700`) and write the file atomically (`0600`).
- Later runs: return the same `hostId`. If the stored `machine` differs from the recomputed value (disk cloned or OS reinstalled), keep the `hostId` and add the warning `'machine-changed'`.
- Corrupt JSON or an invalid UUID (`/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`): rename the file to `identity.json.corrupt-<ms>`, generate a new identity, and add the warning `'regenerated'`.
- Concurrent first-run calls in one process must return the same `hostId` (memoise the in-flight promise per `stateDir`).
- `displayName` = the argument if it's a non-empty string ≤ 64 chars, else `hostname`.
- Add `displayName` to `server/config.mjs` from `file.displayName` (string, trimmed, 1–64 chars, else `undefined`).

Tests (TDD, temp dirs via `mkdtemp`): creates and persists; is stable across calls/reloads; file mode is 0600; `machine-changed` is detected; corrupt file → `regenerated`; the corrupt file is kept aside; the file contains no raw machine-id; concurrent calls share one ID.

## Task 3: Access hardening — Serve over a Unix socket

**Files:** modify `server/access.mjs`, `server/index.mjs`, `server/config.mjs`, `install.sh`, `tests/access.test.mjs`. Create `server/serve-socket.mjs`.

**Problem:** remote (Tailscale Serve) access currently trusts the `tailscale-user-login` header on any loopback TCP connection opened by uid 0 or the owner's own UID. Any root process or `--network host` container can forge it.

**Design (ruled):** Tailscale Serve (≥ 1.80) can forward to `unix:<path>`. Remote identity is accepted only on a Unix socket in a `0700` directory owned by the service user. tailscaled (root) can reach it; other UIDs can't; containers can't unless the path is bind-mounted.

- Config: `config.tailscale.socket` = `process.env.HOMEBASE_SERVE_SOCKET || file.tailscale?.socket || path.join(process.env.XDG_RUNTIME_DIR || \`/run/user/${uid}\`, 'homebase', 'serve.sock')`. Use the `~/.local/state/homebase/serve.sock` fallback when the runtime dir doesn't exist. Validate the path: absolute and ≤ 100 bytes.
- `server/serve-socket.mjs`: `export async function prepareServeSocket(socketPath)` creates the parent dir with `0700` (and `chmod`s it to `0700` if it already exists), refuses if the parent is a symlink or isn't owned by the current UID, and removes a stale socket file (only if it is a socket). It returns the path. `export function listenServeSocket(server, socketPath)` → a Promise that listens and then `chmod 0600`s the socket.
- `requestAccess(headers, {transport, uid, selfUid, remoteOrigin, owner})`, where `transport` ∈ `'tcp' | 'serve'`:
  - `tcp`: `Host` must be one of `localHosts`; `uid === selfUid`; reject if **any** header starting with `tailscale-` is present (`'Forged identity header'`); the Origin, if present, must be in `localOrigins`. Uid 0 is no longer accepted on TCP.
  - `serve`: `Host` must equal the configured remote host; `tailscale-user-login` must equal `owner` (Task 6 widens this to roles); the Origin, if present, must equal `remoteOrigin`. No uid check: filesystem permissions are the anchor. Fail closed if `remoteOrigin` or `owner` is unset.
  - Return `{allowed: true, actor: {kind: 'local'|'tailnet', login: string|null, transport}}` on success and `{allowed: false, error}` on failure.
- `index.mjs`: extract the request handler into a named function. Create the TCP listener as today. When `config.tailscale.origin && config.tailscale.login`, also `http.createServer(handler)` on the serve socket. The handler gets `transport` from which server received the request. If the socket fails, log one line and keep TCP running.
- `install.sh --tailscale`: point Serve at `unix:<socket>` (compute the same default path the agent uses; pass it via config `tailscale.socket` so both agree). On `--in-place` upgrades where the config has `tailscale.origin`: if `tailscale serve status --json` shows the old `http://127.0.0.1:$PORT` proxy, try to re-point it. On failure, print the exact `sudo tailscale serve --bg --https=8443 unix:<socket>` command. Never fail the install over this.
- Remote access over TCP is now denied. Make the error message actionable: `'Remote access now uses a private socket — re-run the installer with --tailscale'`.

Tests: rewrite `tests/access.test.mjs` for the new signature, keeping every existing intent. Add:
- uid 0 on TCP with a ts.net Host + login header → denied;
- a same-UID TCP request carrying any `tailscale-*` header → denied;
- serve transport with the owner login → allowed (actor kind `tailnet`);
- serve transport with the wrong login, wrong Host or bad Origin → denied;
- serve transport with the config unset → denied;
- `prepareServeSocket` sets `0700`, refuses a symlinked parent, and removes only a stale socket (not a regular file);
- an integration test serves `http.createServer` over a real Unix socket in a temp dir, requests it with `http.request({socketPath})`, and checks the socket mode is 0600.

## Task 4: API contract (OpenAPI 3.1)

**Files:** create `docs/api/openapi.json`, `docs/api/README.md`, `tests/openapi.test.mjs`.

JSON, not YAML, so tests can parse it without dependencies. `openapi: "3.1.0"`, `info.version: "1"`. Contents:
- **Envelope schema** `Envelope`: `{protocol: integer (1), hostId: uuid, agentVersion: string, generatedAt: integer ms, data: any}`. **Error schema** `ErrorEnvelope`: `{protocol, hostId, error: {code: string, message: string}}`. Error codes: `unauthorized`, `forbidden`, `not_found`, `bad_request`, `wrong_host`, `unsupported_media_type`, `too_large`, `internal`.
- `GET /api/v1/identity` → `Identity`: `{hostId, displayName, agentVersion, protocol: {version: 1, min: 1}, platform: string, capabilities: string[], warnings: string[], time: integer}`. This response is **not** enveloped: it is the bootstrap document.
- `GET /api/v1/capabilities` → Envelope of `{features: {<id>: {on, detected, forced, reason}}, api: string[]}`. `api` ⊆ `['status','metrics','storage','services','ai','power','energy','events','actions','traffic','alerts','update']`.
- Versioned mirrors (Envelope of the legacy body): GET `status, power, energy, profile, advisor, desktop, machine, update, alerts, traffic, ai/limits, storage, storage/trash, storage/cleanup, storage/item, storage/tree`. POST `action, power, profile, traffic/control, alerts, update, machine, storage`. Data schemas may be `{}` (opaque) except `status`, which documents its top-level keys.
- Security: describe the `X-Server-Token` and `X-Homebase-Host` headers (required on v1 POST) and the role needed per operation via the extension `x-homebase-role: viewer|operator|owner`, using the table in Task 6.
- `docs/api/README.md`: versioning policy (additive changes within v1; legacy `/api/*` kept until 3.0), envelope, error codes, host binding.

Tests: the document parses; `openapi === '3.1.0'`; every operation has `x-homebase-role` ∈ the three roles and an `operationId`; every path starts with `/api/v1/`. Task 5 adds the router-parity test.

## Task 5: Versioned API v1

**Files:** create `server/api-v1.mjs`, `tests/api-v1.test.mjs`. Modify `server/index.mjs`. Extend `tests/openapi.test.mjs`.

- `server/api-v1.mjs` exports:
  - `PROTOCOL = Object.freeze({version: 1, min: 1})`
  - `V1_GET = [...]` and `V1_POST = [...]`: the mirrored legacy suffixes from Task 4, plus `identity` and `capabilities` in `V1_GET`.
  - `envelope({hostId, agentVersion, now}, data)` and `errorEnvelope({hostId}, code, message)`
  - `toLegacy(pathname)` → `'/api/' + suffix`, or `null` if the path isn't a v1 path
  - `apiCapabilities(features)` → the `api` list (always includes `status, metrics, storage, services, power, events, actions, alerts, update`; adds `ai` / `energy` / `traffic` when the feature is `on`)
- `index.mjs`: load the identity once at startup via `loadIdentity({displayName: config.displayName})`. Route `/api/v1/*` as follows:
  - `identity` → the bootstrap doc (Task 4 shape; `platform` = existing `PLATFORM`, `capabilities` = `apiCapabilities(...)`, `time` = `Date.now()`);
  - `capabilities` → envelope;
  - other GETs → call the same legacy handler and wrap the result (for `status`, wrap the parsed status object; legacy `/api/status` caching stays unchanged);
  - POSTs → same token / content-type / size checks as legacy, **plus** header `x-homebase-host` must equal `hostId`, else 409 `wrong_host`;
  - errors → `errorEnvelope` with the right code and status (400/403/404/409/413/415/500);
  - unknown v1 path → 404 `not_found`.
- Legacy `/api/*` responses must stay unchanged.
- Refactor only as far as needed to share handlers: `handlePost` and `GET_ROUTES` stay the single source of truth.

Tests: unit-test `envelope`, `errorEnvelope`, `toLegacy` and `apiCapabilities`. Add a router-parity test in `tests/openapi.test.mjs`: the set of OpenAPI v1 paths equals `V1_GET ∪ V1_POST` mapped to `/api/v1/<suffix>`, and each path's HTTP method matches.

## Task 6: Roles, per-action authorization and audit log

**Files:** create `server/authz.mjs`, `server/audit.mjs`, `tests/authz.test.mjs`, `tests/audit.test.mjs`. Modify `server/access.mjs`, `server/config.mjs`, `server/index.mjs`, `docs/api/openapi.json` (only if the role table changes).

- Roles, ordered `viewer < operator < owner`. Config `access.roles`: object `{"<tailscale login>": "viewer"|"operator"|"owner"}`. Drop invalid entries with a console warning. `config.tailscale.login` is always `owner`. Local same-UID TCP is `owner`. A serve-transport login with no role → denied (default deny). `requestAccess` (serve) now accepts any login with a role and returns `actor.role`.
- `server/authz.mjs`: `requiredRole(method, legacyPath, payload)` → role or `null` (null = unknown → deny). `authorize(actor, method, legacyPath, payload)` → `{allowed, required, error?}`. Table:
  - **viewer:** GET `status, power, energy, profile, advisor, desktop, machine, update, alerts, traffic, ai/limits, storage`, plus v1 `identity, capabilities`.
  - **operator:** GET `storage/trash, storage/cleanup, storage/item, storage/tree`; POST `action` (all kinds, including docker logs and tmux capture); POST `alerts, traffic/control, profile, power`; POST `storage` with action ∈ `scan, cancel`; POST `update` with action `check`.
  - **owner:** POST `machine`; POST `update` with action `apply`; POST `storage` with action ∈ `cleanup, delete-prepare, delete, delete-prepare-many, delete-many, trash-restore, trash-purge`.
  - Anything else → `null` → deny.
- Enforce in `index.mjs` for legacy and v1 alike, after `requestAccess` and before the handler. A denial is 403 `forbidden` (v1: `errorEnvelope`).
- `server/audit.mjs`: `createAudit({file = ~/.local/state/homebase/audit.jsonl, maxBytes = 1_048_576, now})` → `{record(entry)}`. It appends one JSON line `{at, hostId, actor: login|'local', role, transport, method, path, action, target, outcome: 'ok'|'denied'|'error', error?}`. `action` and `target` are taken only from the allowlisted payload fields `kind, action, id, mount, tool, mode`, each truncated to 120 chars. `password`, `path(s)` contents and any other field are never written. When the file exceeds `maxBytes`, rotate it to `audit.jsonl.1` (keep one). Writes are serialised through a promise chain, and a failure is logged once without throwing.
- Record every POST (ok, denied or error) and every denied request (including access denials, with actor `'unknown'`). Do not record successful GETs.

Tests: the full role table, including unknown path/action → deny; viewer can't POST; operator can't delete or power off; owner can do all; roles parsed from config; unknown login denied. Audit: entries contain no `password` even when the payload has one; rotation happens at `maxBytes`; mode is 0600; concurrent records all land.

## Task 7: Integration reliability primitive

**Files:** create `server/integration.mjs`, `tests/integration.test.mjs`.

`createIntegration({name, collect, timeoutMs = 10000, baseBackoffMs = 30000, maxBackoffMs = 1800000, failureThreshold = 3, staleAfterMs, validate = () => true, now = Date.now, random = Math.random})` → `{run({force}), health(), lastGood()}`:
- `run` calls `collect({signal})` with an `AbortSignal.timeout(timeoutMs)`. The result must pass `validate(result)`; a failed validation counts as a failure with the reason `'schema'`.
- **Success:** reset failures, store last-good `{value, at}`, state `healthy`.
- **Failure:** `failures++`; next attempt = `now + min(maxBackoffMs, baseBackoffMs * 2 ** (failures - 1)) * (0.5 + random() / 2)` (jitter). After `failureThreshold` consecutive failures the circuit is `open`, and `run` returns without calling `collect` until the next-attempt time (half-open: one trial call). `force: true` bypasses the backoff but not an open circuit within its first `baseBackoffMs`.
- `run` returns `{value: lastGood.value ?? null, health}`. `health` = `{name, state, source: 'live'|'cache'|'none', asOf, failures, reason, nextAttemptAt}`, where `state` is:
  - `healthy`: the last attempt succeeded;
  - `degraded`: it failed but last-good is newer than `staleAfterMs`;
  - `stale`: it failed and last-good is older than `staleAfterMs`;
  - `unavailable`: there's no last-good value.
- Errors never throw out of `run`. Reasons are short strings (`'timeout'`, `'schema'`, `'http 429'`, or `error.message` truncated to 120 chars). Collectors signal an HTTP status by throwing an `Error` with a `.status` property.
- Missing data is `null`, never zero.

Tests (fake `now` / `random` / `collect`): success path; timeout → `degraded` with last-good; exponential growth with jitter bounds; circuit opens after the threshold and skips `collect`; half-open recovery; `stale` vs `degraded` around `staleAfterMs`; schema failure; no throw on a collector exception; and two integrations are isolated (one failing doesn't affect the other).

## Task 8: AI-limit providers on the reliability primitive

**Files:** modify `server/ai-limits.mjs`, `tests/ai-limits.test.mjs`.

- Inside `createAiLimits`, wrap each provider (`codex`, `claude`, `antigravity`) in `createIntegration` from Task 7 (one per provider; `staleAfterMs` = 30 min). Replace the ad-hoc `backoffUntil` map and the `_backoff` handling with it; the reader functions' behaviour and signatures stay intact (they keep their internal fallback logic). The adapter treats a result with `_backoff: true` as a failure for scheduling, while still returning the reader's fallback result.
- Each agent entry in `get()` gains `health: {state, source, asOf, failures, reason, nextAttemptAt}`. `status()` entries gain `health.state`. If a provider throws, the other providers still return.
- Never report `maxPercent: 0` for an agent whose data is unavailable: `status()` already filters to `available`; keep that and add a test.
- Every existing test in `tests/ai-limits.test.mjs` must pass unmodified. New tests: one provider timing out does not delay or fail the others; health becomes `degraded` and then `stale`; backoff is respected without `force`; the persisted state file still contains no tokens.
