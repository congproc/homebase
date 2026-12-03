# Homebase 2.0 Threat Model

This describes the implementation on `hb2/foundation`. The agent runs as a systemd user service on Linux. Local TCP binds to `127.0.0.1`; remote HTTPS terminates at Tailscale Serve and reaches the agent over a private Unix socket (`server/index.mjs:367-395`). The design excludes public listeners, Funnel, and port forwarding.

Specification and plan are in [Homebase 2.0 handoff](HOMEBASE-2.0-HANDOFF.md) and [Foundation tasks](plans/2026-12-02-hb2-foundation.md).

## 1. Assets

### 1.1 Host control

The agent controls machine lifecycle, power profiles, systemd services, Docker containers, tmux sessions, local AI agents, self-updates, and storage cleanup and deletion. The service user handles ordinary operations. Selected root operations go through the optional `homebase-power` helper (`server/index.mjs:233-270`, `system/homebase-power:307-328`).

### 1.2 Secrets

Provider OAuth credentials and Tapo credentials stay on the host. Linux account passwords for sensitive actions pass to the password checker on stdin. The per-process mutation token is generated in memory and delivered to authorized clients in both status endpoints (`server/ai-limits.mjs:221-275`, `server/config.mjs:42-45`, `server/machine.mjs:35-66`, `server/index.mjs:37,159,291-298`).

### 1.3 Private data

Host telemetry, storage paths, Docker logs, tmux captures, and traffic records can expose information about the host and its users. Per-route role checks gate this data in the API, and file permissions restrict the underlying audit records (`server/authz.mjs:4-34`, `server/index.mjs:335-347`, `server/audit.mjs:34-43`).

### 1.4 Security-critical files

| Path | Ownership and mode | Contents and implementation |
| --- | --- | --- |
| `~/.config/homebase/config.json` | Service user, directory `0700`, file `0600` at creation | Port, roles, Tailscale settings and optional Tapo credentials (`install.sh:50-55`, `server/config.mjs:42-45,54-75`). |
| `~/.local/state/homebase/identity.json` | Service user, created with directory `0700` and file `0600` | Persistent host UUID and salted machine fingerprint, implemented in Task 2 (`server/identity.mjs:22-43`). |
| `~/.local/state/homebase/audit.jsonl` | Service user, directory created with `0700`, file `0600` | Access and mutation records, implemented in Task 6. Rotates at 1 MiB with one `.1` archive (`server/audit.mjs:22-43`). |
| `~/.local/state/homebase/ai-limits.json` | Service user, directory created with `0700`, file `0600` | Quota snapshots and history, implemented in Task 8 (`server/ai-limits.mjs:307-325,375`). |
| `$XDG_RUNTIME_DIR/homebase/serve.sock` | Service user, directory `0700`, socket `0600` | Private Serve listener, implemented in Task 3. Uses `/run/user/<uid>` when the runtime variable is unset and falls back to `~/.local/state/homebase/serve.sock` when the runtime directory is unavailable (`server/config.mjs:21-28`, `server/serve-socket.mjs:6-31`). |
| `/usr/local/sbin/homebase-power`, `/etc/sudoers.d/homebase-power`, `/etc/homebase/owner` | Root, `0755`, `0440`, and `0644` respectively | Allowlisted helper, validated sudoers rules, and installer-selected owner (`system/install-power.py:8-33,63-67`). |
| `/run/homebase-power.lock` | Root, `0600` | Serializes helper writes. Opened with `O_NOFOLLOW` (`system/homebase-power:101-115`). |

## 2. Actors and trust boundaries

| Actor | Boundary |
| --- | --- |
| Service user and same-UID processes | A verified non-root peer with the service UID is a local owner. That account already controls the service and its files (`server/access.mjs:9-26,49-56`). |
| Other local users and host-network containers | TCP applies the UID check to shared loopback, including UID 0. Reaching the Serve listener requires access to the Unix socket and its private directory (`server/access.mjs:49-55`, `server/serve-socket.mjs:6-31`). |
| Tailnet browsers and clients | Tailscale Grants govern reachability. Homebase trusts Serve's reissued identity and forwarded host headers on the private socket. The configured login is owner, with explicit roles for other logins (`server/access.mjs:58-71`). |
| Untrusted web pages | Transport-specific Host and Origin checks, browser security headers, and POST token, media type and size checks protect API entry points. Over Serve, origins in `access.allowedOrigins` can read the Fleet Glance identity and summary endpoints subject to the caller's Tailscale role (§3.4). |
| Agent calling the root helper | `sudo -n` and argument arrays reach the fixed-purpose helper. Helper-side validation and sudoers form the root boundary (`server/sudo.mjs:13`, `server/machine.mjs:51-66`, `system/install-power.py:13-20`, `system/homebase-power:307-328`). |
| External providers | Each quota provider has independent reliability state (`server/ai-limits.mjs:307-314,328-389`). |
| Future paired clients and peer hosts | Clients connect directly to each host over mesh HTTPS and verify TLS, host ID, and role per endpoint. Pairing and exports must keep credentials isolated by host. |

## 3. Threat table

| ID | Threat | Current state | Implementation |
| --- | --- | --- | --- |
| T-01 | Forged Tailscale identity over loopback | TCP denies the remote host, any `tailscale-*` header, unknown UIDs, and UID 0. The private socket accepts Serve identity (`server/access.mjs`, `server/serve-socket.mjs:6-31`). | Implemented in Task 3. |
| T-02 | DNS rebinding or unexpected host | TCP accepts configured loopback hosts. Serve requires an exact, single `X-Forwarded-Host` for the configured HTTPS `*.ts.net` origin and accepts `Host: localhost` or the matching remote host (`server/access.mjs`). | Implemented in Task 3. |
| T-03 | Cross-origin reads or mutations | Exact Origin checks apply when an Origin is present. The Fleet Glance read exception applies only over Serve. POSTs require the process token and `application/json`, accept up to 32 KiB measured in bytes, and require a same-origin match when an Origin is present. v1 POSTs also require host binding. Responses have CSP and browser isolation headers (`server/access.mjs`, `server/cors.mjs`, `server/index.mjs`, `server/api-v1.mjs`). | Implemented in the foundation and Fleet Glance. |
| T-04 | Cross-host replay or misdirected mutation | v1 POSTs require `X-Homebase-Host` matching the persisted UUID. Missing or mismatched host binding returns `409 wrong_host` after token validation (`server/identity.mjs:22-40`, `server/api-v1.mjs:33-54`). | Implemented in Tasks 2, 4, and 5. |
| T-05 | Privilege escalation via over-broad roles | Legacy and v1 routes enforce per-route and per-action roles. Unknown routes and methods return 404 after transport access and before role checks. Unknown actions on role-by-action routes return 403. Audit covers POST outcomes and 403 denials, including denied Fleet Glance preflights. R14 limits unauthenticated denials (`server/authz.mjs:4-34`, `server/index.mjs`, `server/api-v1.mjs:40-59`, `server/audit.mjs:55-85`). | Implemented in Tasks 5 and 6 and the R14 follow-up. |
| T-06 | Secret leakage in responses, logs and caches | API JSON uses `Cache-Control: no-store`. Audit allowlists payload fields and filters errors. AI quota persistence stores normalized results and history. Host identity stores a hash of machine ID salted with host ID (`server/index.mjs:143`, `server/audit.mjs:9-20,77-85`, `server/ai-limits.mjs:320-325,375`, `server/identity.mjs:22-35`). Handler error messages can reach API clients (`server/index.mjs:347`, `server/api-v1.mjs:78`). | Implemented in Tasks 2, 6, and 8. Stages 3–4 exclude credentials, file contents and terminal output from exports and offline caches. |
| T-07 | Root-helper abuse or destructive filesystem action | The helper uses isolated Python, explicit dispatch, argument validation, and root-side password verification for shutdown. The agent enforces roles before privileged dispatch and checks deletion guards (`system/homebase-power:1,149-157,172-187,206-218,307-328`, `server/authz.mjs:8-25`, `server/delete.mjs:10-37`). | Existing helper safeguards and Task 6 role enforcement. |
| T-08 | Cloned host or endpoint reassignment | Persisted UUID v4 is exposed by `GET /api/v1/identity`. Fingerprint changes produce `machine-changed`. Corrupt identity files are preserved and regenerated with a `regenerated` warning (`server/identity.mjs:22-40`, `server/api-v1.mjs:61-65`). | Implemented in Tasks 2 and 5. Client duplicate detection belongs to Stage 3. |
| T-09 | Provider timeout, bad schema, or repeated errors | Each AI provider has timeout, validation, jittered exponential backoff, circuit breaking, and per-provider error isolation. Usable cached data is degraded and becomes stale after 30 minutes. Missing quota is reported as unavailable (`server/integration.mjs:33-116`, `server/ai-limits.mjs:173-188,328-402`). | Implemented in Tasks 7 and 8. |
| T-10 | Offline data mistaken for live data | Dashboard and `/fleet` precache versioned app assets via `/sw.js` (never caching `/api/*`) and persist allowlisted sanitized snapshots + bounded tiered rollups in IndexedDB (`<= 25 MB` including app assets); shared SwiftUI Apple client persists sanitized snapshots + tiered rollups (`<= 25 MB`) in app-private storage with Keychain for secrets. Cached views show timestamps, disable all mutations with no offline queue/replay, expire snapshots on TTL, and immediately purge host cache on `403` revocation (`vite.config.ts`, `src/lib/offline-model.mjs`, `src/lib/offline-store.ts`, `apple/Sources/HomebaseCore/OfflineCacheStore.swift`, `apple/Sources/HomebaseCore/FleetCoordinator.swift`). | Implemented in Stage 3d (PWA) and Stage 4 (Apple SwiftUI client). |
| T-11 | TrueNAS API key exposure or over-broad NAS mutation | NAS-local bridge keeps the TrueNAS API key in a NAS-side secret file, rejects non-loopback `http://` URLs, enforces strict TLS verification (optional pinned CA), hard-allowlists read-only TrueNAS JSON-RPC 2.0 / REST v2.0 methods (with opt-in `operator` service/app controls only), redacts secrets from all errors/logs, and terminates Tailscale Serve on a private Unix socket (`server/truenas-client.mjs`, `server/truenas-adapter.mjs`, `server/truenas-bridge.mjs`). | Implemented in Stage 3c (TrueNAS SCALE bridge). |

### 3.1 Serve isolation and recovery (T-01, T-02)

The private socket is the trust anchor. Serve overwrites `X-Forwarded-Host` and can rewrite `Host` to `localhost` for `unix:` targets. Homebase uses the forwarded host only on that socket. Socket setup checks the parent directory's ownership and symlink status, removes stale socket entries, and refuses to replace regular files (`server/access.mjs`, `server/serve-socket.mjs:6-31`).

The installer detects existing Serve setups in Homebase configuration and systemd drop-ins. It replaces the TCP Serve target before installing files, rewriting the unit, or restarting the service. If it cannot set the target, the previous proxy configuration and running agent remain in place, and the recovery command appears in the installer output and in the dashboard's `~/.local/state/homebase/update.log`.

- Serve needs a version with `unix:` targets. Version 1.104 is verified and 1.80.3 lacks support. After upgrading Tailscale, re-run `./install.sh --tailscale`.
- Setting the socket target needs sudo once. Run the recovery command from a terminal on the server so the installer can prompt for the sudo password.
- To roll back, run the Homebase 1.17 installer with `--tailscale` to repoint Serve to `http://127.0.0.1:PORT` using the configured port.

### 3.2 Role and audit boundary (T-05, T-06)

| Role | Permitted operations |
| --- | --- |
| `viewer` | Main GETs, including telemetry, traffic, top-level storage, and v1 identity, summary, and capabilities. |
| `operator` | Viewer access plus detailed storage GETs, routine service/container/tmux/agent/desktop actions, power, profile, alerts and traffic controls, storage `scan` and `cancel`, and update `check`. |
| `owner` | Operator access plus reboot/poweroff, update `apply`, storage cleanup, deletion and trash mutations. |

- **Audit fields.** The log records actor, role, transport, method, outcome and pathname, capped at 256 characters. A denied Serve login is recorded as `attemptedLogin` (up to 254 characters), with actor `unknown` and role `null`. Allowed payload fields are `action`, `mode`, and the first string from `id`, `mount`, `tool`, or `kind` as the target (120 characters each). Password and `path`/`paths` payload fields are excluded (`server/index.mjs:307-322,354-362`, `server/audit.mjs:9-20,77-85`).
- **R14 unauthenticated-denial limiter.** Unknown-role 403 denials share a token bucket with a burst of 20 and a refill of 20 per minute. They are also suppressed if accepting the write would exceed the 1,000-entry pending queue threshold. The next logged record is preceded by a `suppressed` count when needed. Authenticated writes bypass these limits (`server/audit.mjs:5-7,28-30,55-75`).
- **Route ordering.** Transport access checks run first. Both API routers then reject unknown paths and methods with JSON 404 before POST checks or role authorization (`server/index.mjs:318-340`, `server/api-v1.mjs:40-59`).

### 3.3 Root helper and deletion (T-07)

The sudoers rules for `service *` and `smart *` rely on helper-side command, argument-count, and path checks. Machine operations reverify the owner password via `unix_chkpwd`. The agent caps password failures at five per 15 minutes. Deletion runs as the service user with protected path, mountpoint, symlink, package ownership and open-file checks (`system/install-power.py:13-20`, `system/homebase-power:149-157,172-187,206-218,307-328`, `server/machine.mjs:15-26,35-66`, `server/delete.mjs:10-37`).

### 3.4 Fleet Glance cross-origin reads (T-03)

Over the private Serve socket, `access.allowedOrigins` allows exact HTTPS origins to issue `GET` and its `OPTIONS` preflight on `/api/v1/identity` and `/api/v1/summary`. The list defaults to empty. Entries include any non-default port and exclude wildcards, paths, and trailing slashes. Both the forwarded host and the caller's Tailscale role are checked. Tailscale identifies the caller on each connection, so browser requests omit credentials and Homebase omits `Access-Control-Allow-Credentials`.

Matching responses include `Access-Control-Allow-Origin` and `Vary: Origin` even when access fails. Gzipped JSON responses also vary by `Accept-Encoding`. An authorized preflight returns an empty `204` with `Access-Control-Allow-Methods: GET` and `Access-Control-Max-Age: 600` and is exempt from auditing. A denied preflight returning `403` is audited under the standard denial limits. TCP and requests outside this exception retain their existing Origin checks.

Identity and summary reads do not keep the dashboard's five-second background collection loop active. Summary reuses the current snapshot for up to 15 seconds and awaits an on-demand collection when the snapshot is missing or older.

When Serve handles `/fleet` or `/fleet.html` and the configured origin is an exact HTTPS origin with a valid DNS hostname of at least four labels ending in `ts.net`, those pages extend CSP `connect-src` to `'self' https://*.<tailnet>:*`. Homebase derives `<tailnet>` by dropping the origin hostname's first label. Other pages and local TCP use `connect-src 'self'`. `Cross-Origin-Resource-Policy: same-origin` still applies to responses. CORS-mode fetches are governed by the CORS policy (`server/access.mjs`, `server/cors.mjs`, `server/index.mjs`).

### 3.5 Pairing, discovery, and registry transfer (T-06, T-08)

- **QR pairing (`homebase pair`).** Pairing URLs place `{v, endpoint, hostId, name}` in the URL fragment (`#pair=...`) so pairing metadata is never sent in HTTP requests or server logs, and contain zero secrets or credentials (`server/pair.mjs`, `server/cli.mjs`). Opening or pasting a pairing payload on `/fleet` always verifies live HTTPS TLS, `GET /api/v1/identity`, and authorization, and refuses registration if the live `hostId` differs from the payload's `hostId`.
- **Agent-assisted discovery (`GET /api/v1/discovery`).** Same-origin only (`viewer` role, never in `FLEET_READ_PATHS`) and configurable via `discovery.enabled`. Reads local `tailscale status --json` without admin API tokens or network scans, filters peers to the same tailnet suffix while excluding expired, funnel, shared-in, and mobile devices, and strips IPs and keys (`server/discovery.mjs`). The client probes candidates with bounded concurrency over HTTPS and requires explicit user confirmation to save.
- **Registry import/export.** Exports include only allowlisted registry fields (`address`, `hostId`, `displayName`, `label`, `addedAt`, plus `preferredOrigin`), excluding snapshots, tokens, and credentials. Imports validate every field, detect duplicate or changed endpoints, and refuse to overwrite an existing address whose pinned `hostId` differs (`src/fleet/state.mjs`).
- **In-app fleet origin management (`GET`/`POST /api/v1/fleet/origins`, `#allow=`).** Same-origin and `owner`-role only (never in `FLEET_READ_PATHS`), requiring `X-Server-Token` and `X-Homebase-Host`, capped at 32 exact HTTPS origins, atomically persisted to `config.json` (`0600`), hot-applied in memory without restart, and audited with action and target origin (`server/fleet-origins.mjs`, `server/audit.mjs`). Opening `/fleet#allow=<origin>` never auto-submits: `/fleet` strips the fragment, requires the target origin to be an exact HTTPS origin on the same tailnet, requires an explicit owner confirmation click, and only redirects back to that validated same-tailnet origin.
- **In-app password-verified setup (`GET`/`POST /api/v1/setup`).** Same-origin and `owner`-role only, requiring `X-Server-Token`, `X-Homebase-Host`, and server-account password verification via PAM (`verifyOwnPassword` with 5-attempt / 15-minute lockout). Dispatches only fixed, hardcoded setup commands (`install-power.py --user <self>` or `tailscale serve --bg --https=<port> unix:<configured-socket>`) using `sudo -S -k -p ''` with zero user-supplied command arguments; passwords pass on stdin only and are excluded from logs, responses, and audit records (`server/setup.mjs`).

### 3.6 TrueNAS SCALE restricted bridge (T-06, T-09, T-11)

- **NAS-local isolation:** Runs as a minimal non-root container on TrueNAS SCALE alongside a `tailscale/tailscale` sidecar proxying HTTPS to `unix:/run/homebase/serve.sock` (`truenas/docker-compose.yml`, `truenas/serve-config.json`). It persists its own independent host UUID and serves `/api/v1/*`, `/fleet`, and `/` directly, so Ubuntu never proxies NAS traffic or holds NAS credentials.
- **Credential & TLS hygiene:** The TrueNAS API key is read from a `0600` file or container env, never returned in responses, logs, audit entries, or offline caches, and scrubbed from errors via `sanitizeSecret`. Plaintext `http://` is rejected for non-loopback hosts, and TLS certificate validation is never disabled (pinned local CAs use `TRUENAS_CA_FILE` / `NODE_EXTRA_CA_CERTS`).
- **Hard method allowlist & reliability:** `server/truenas-client.mjs` supports TrueNAS JSON-RPC 2.0 WebSocket (`/api/current`) and REST v2.0 (`/api/v2.0`) with an explicit read-only method allowlist by default; optional `service`/`app` start/stop controls require `TRUENAS_ALLOW_CONTROLS=true` plus `operator` role, `X-Server-Token`, and `X-Homebase-Host`. `server/truenas-adapter.mjs` wraps polling in `createIntegration` for timeout, validation, jittered backoff, circuit breaking, and degraded/stale last-good isolation.

## 4. Out of scope and accepted risks

- Host root, physical access, or a compromised service account can bypass the local trust boundaries.
- Remote authentication depends on the Tailscale account, client device, daemon, and control plane. Access depends on tailnet Grants.
- Resource exhaustion by local processes remains out of scope beyond request size, password lockout, and audit denial limits.
- Future offline clients can learn about revocation only after connectivity resumes. Stages 3–4 address cache expiration and removal after observed revocation.

## 5. Security test matrix

| Threat | Test files | Status | Assertions |
| --- | --- | --- | --- |
| T-01 | `tests/access.test.mjs` | Exists | Reject UID 0 and forged TCP identity. Verify private directory/socket modes, symlink rejection, and stale socket handling. |
| T-02 | `tests/access.test.mjs` | Exists | TCP Host checks, exact socket-only forwarded host, denial when remote access is unset, and migration command. |
| T-03 | `tests/access.test.mjs`, `tests/cors.test.mjs`, `tests/api-v1.test.mjs` | Exists | Exact Origin matching, rejection of lookalikes, Serve-only reads and preflights, denial on other routes and POSTs, role gating, TCP isolation, CORS and CSP helpers, token checks, and POST body errors. |
| T-04 | `tests/api-v1.test.mjs`, `tests/openapi.test.mjs` | Exists | Host binding, error envelopes, and v1 route/method parity. |
| T-05 | `tests/authz.test.mjs`, `tests/access.test.mjs`, `tests/audit.test.mjs`, `tests/api-v1.test.mjs` | Exists | Role and action matrix, unknown routes before authorization, unlisted login attribution, audit limiting and suppression. |
| T-06 | `tests/audit.test.mjs`, `tests/identity.test.mjs`, `tests/ai-limits.test.mjs` | Exists | Audit permissions, rotation and redaction, hashed machine ID, AI state without OAuth tokens. |
| T-07 | `tests/test_power.py`, `tests/machine.test.mjs`, `tests/delete.test.mjs`, `tests/authz.test.mjs` | Exists | Helper allowlists, password validation and lockout, deletion guards, and role gating. |
| T-08 | `tests/identity.test.mjs`, `tests/api-v1.test.mjs` | Exists | Persisted UUID v4, concurrent initialization, machine changes, corrupt state recovery, and identity output. |
| T-09 | `tests/integration.test.mjs`, `tests/ai-limits.test.mjs` | Exists | Timeout, schema validation, backoff, circuit behavior, cached health aging, and corrupt snapshot isolation. |
| T-10 | `tests/offline-model.test.mjs`, `apple/Tests/HomebaseCoreTests/OfflineCacheStoreTests.swift` | Exists (PWA verified on Linux; Apple verified via macOS CI / Xcode) | Snapshot secret/log stripping, tiered rollups, expiration, 25 MB oldest-first pruning, 403 revocation purge, and service worker `/api/` exclusion. |
| T-11 | `tests/truenas-client.test.mjs`, `tests/truenas-adapter.test.mjs`, `tests/truenas-bridge.test.mjs` | Exists | Non-loopback HTTP rejection, secret redaction, hard method allowlists, WS JSON-RPC 2.0 & REST v2.0 fallback, ZFS ARC/pool mapping, integration backoff/circuit breaker, Serve socket RBAC/CORS, and independent `/fleet` serving. |
