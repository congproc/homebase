# Homebase 2.0 Threat Model

**Status:** Baseline for Stages 1–2 (`hb2/foundation`, cut from v1.17.0).
**Binding specification:** [`docs/HOMEBASE-2.0-HANDOFF.md`](HOMEBASE-2.0-HANDOFF.md).
**Implementation plan:** [`docs/plans/2026-12-02-hb2-foundation.md`](plans/2026-12-02-hb2-foundation.md) (Tasks 2–8).

Homebase runs a lightweight Node.js agent on each Linux host as an unprivileged systemd user service bound to `127.0.0.1` (`server/index.mjs:276`, `install.sh:73-91`), reached remotely via Tailscale Serve HTTPS (`https://<host>.ts.net:8443`) with no public listener, Funnel, or port forwarding. Homebase 2.0 evolves this into a mesh-first multi-host platform where web/PWA and native Apple clients connect directly to each independently reachable host (plus TrueNAS SCALE via a restricted adapter) without a central hub or cross-host credential replication.

This document is grounded in the v1.17.0 codebase (`server/access.mjs`, `server/index.mjs`, `server/sudo.mjs`, `server/machine.mjs`, `system/homebase-power`, `install.sh`, and supporting modules) and separates controls that **exist today** from mitigations **planned** in Tasks 2–8 and Stages 3–4.

---

## 1. Assets

### 1.1 Host control (integrity & availability)
- **Machine lifecycle and power:** Reboot and poweroff (`server/machine.mjs:8,51-66`, `system/homebase-power:179-187`), nightly sleep timer and `/etc/homebase/power.json` (`system/homebase-power:117-146`), CPU/GPU power profiles and Intel RAPL / NVIDIA limits (`system/homebase-power:275-304`), and display manager start/stop (`system/homebase-power:160-169`).
- **Services, containers, and sessions:** User and custom system `systemd` units (`server/actions.mjs:22-39`, `system/homebase-power:149-157`), Docker container start/stop/restart (`server/index.mjs:240`), tmux session create/kill (`server/actions.mjs:15-20`, `server/index.mjs:241-242`), AI agent process start/stop (`server/actions.mjs:41-60`), and agent self-update (`server/index.mjs:216-220`).
- **Filesystem mutations:** File/directory deletion, multi-delete, trash restore/purge (`server/index.mjs:208-213`, `server/delete.mjs:10-37`), and root-assisted cleanup (`apt-get clean`, `journalctl --vacuum-size`, disabled snap removal at `system/homebase-power:226-246`).

### 1.2 On-host secrets (confidentiality)
- **AI provider OAuth files:** Local credentials read on the originating host only — `~/.codex/auth.json` (`server/ai-limits.mjs:212`), `~/.claude/.credentials.json` (`server/ai-limits.mjs:228`), and `~/.gemini/antigravity-cli/antigravity-oauth-token` (`server/ai-limits.mjs:251`). Never replicated or exposed over HTTP.
- **Tapo smart-plug credentials:** `energy.tapo.email` and `energy.tapo.password` stored in `~/.config/homebase/config.json` (`0700` dir, `0600` file, `install.sh:50-55`; parsed at `server/config.mjs:32-39`).
- **Linux account password:** Supplied interactively to confirm destructive storage actions (wired at `server/index.mjs:53`, `server/machine.mjs:35-47`) and reboot/poweroff (`server/machine.mjs:51-66`, `system/homebase-power:172-187`). Passed to `unix_chkpwd` over stdin only; never logged or stored.
- **Per-process mutation token:** 32-byte random `X-Server-Token` held in agent memory and delivered via authenticated `GET /api/status` (`server/index.mjs:31,147,265-266`).
- **Future client credentials (Stages 3–4):** Scoped TrueNAS API keys kept in Apple Keychain or a NAS-local bridge; never persisted in browser storage.

### 1.3 Privacy and operational data (confidentiality)
- **Host paths and telemetry:** Directory trees, cleanup candidates, trash listings (`server/index.mjs:191-206`), running processes and `/proc/<pid>/cmdline` script basenames (`server/index.mjs:59-66,90,103`), host IPv4 addresses (`server/index.mjs:106`), and traffic/energy logs.
- **Interactive outputs and logs:** Recent Docker container logs (`--tail 80`, `server/index.mjs:240`), tmux pane captures (`-S -80`, `server/index.mjs:243`), the in-memory 30-entry event ring (`server/index.mjs:36`), and the planned `0600` `audit.jsonl` trail (Task 6).

### 1.4 Security-critical on-host files and permissions

| Path | Owner & Mode | Contents & Code Reference |
| --- | --- | --- |
| `~/.config/homebase/config.json` | Service user, dir `0700` / file `0600` | Port, Tailscale origin/login, Tapo credentials, planned `access.roles` (`install.sh:50-55`). |
| `~/.local/state/homebase/*.json(l)` | Service user, dir `0700` / file `0600` | AI quota state (`server/ai-limits.mjs:311-313`), planned `identity.json` (Task 2) and `audit.jsonl` (Task 6); unit uses `UMask=0077` (`install.sh:85`). |
| `$XDG_RUNTIME_DIR/homebase/serve.sock` | Service user, dir `0700` / socket `0600` | **Planned (Task 3):** Private Unix socket for Tailscale Serve forwarding (fallback `~/.local/state/homebase/serve.sock`). |
| `/usr/local/sbin/homebase-power` | `root:root`, `0755` | Allowlisted Python root helper (`system/install-power.py:8,67`, `system/homebase-power:1`). |
| `/etc/sudoers.d/homebase-power` | `root:root`, `0440` | `visudo`-checked `NOPASSWD` rules for fixed helper subcommands (`system/install-power.py:13-20,31-33`). |
| `/etc/homebase/owner` | `root:root`, `0644` | Authoritative owner username read by `homebase-power` for `unix_chkpwd` and `runuser` (`system/install-power.py:63`, `system/homebase-power:28-34`). |
| `/run/homebase-power.lock` | `root:root`, `0600` | Serializes sleep/profile writes; opened with `O_NOFOLLOW \| O_CLOEXEC` (`system/homebase-power:101-115`). |

---

## 2. Actors and Trust Boundaries

```text
[Owner / Tailnet Browser / Future Client]
          │ HTTPS (Tailscale Serve, *.ts.net:8443)
          ▼
     [tailscaled] ──(Today: loopback TCP 127.0.0.1:8787)──▶ [Homebase Agent (user UID)]
                  ──(Task 3: 0600 Unix socket in 0700 dir)─▶     │
                                                                 ├──▶ [sudo -n homebase-power (root)]
[Local Same-UID Process] ──(loopback TCP, owner-equiv)──────────▶│
[Other Local UIDs / Containers] ──X (blocked: UID / socket perm) │
[Untrusted Web Tab] ──X (blocked: Host, Origin, CSP, Token)      └──▶ [External APIs / Local CLIs]
```

### 2.1 Actors

| Actor | Reachability & Auth Path | Trust Level & Rationale |
| --- | --- | --- |
| **Owner browser via Tailscale Serve** | HTTPS to `https://<host>.ts.net:8443`; `tailscaled` terminates TLS and injects `Tailscale-User-Login`. | **Trusted (`owner`)** once authenticated over Serve transport with exact `Host`, `Origin`, and verified owner login. |
| **Local same-UID processes** | Loopback TCP `127.0.0.1:<port>` (`peerUid === selfUid`). | **Owner-equivalent (`owner`)** by design: any same-UID process already has full read/write access to `~/.config/homebase/config.json`, AI OAuth files, `~/.local/state/homebase/`, and the systemd user bus, and can talk to the agent locally. Still denied `tailscale-*` headers on TCP (Task 3). |
| **Other local UIDs** | Loopback TCP on a shared Linux host. | **Untrusted.** Denied on TCP via `/proc/net/tcp*` UID lookup (`server/access.mjs:9-23,47`); excluded from `0700`/`0600` config/state (`install.sh:50-55,85`) and the Task 3 Serve socket. |
| **Root processes & `--network host` containers** | Host root reaches all files/sockets; `--network host` containers running as UID 0 share the host loopback stack. | **Host root:** accepted risk (§4). **`--network host` containers:** **untrusted.** Today those running as UID 0 bypass `server/access.mjs:46` via loopback TCP (`uid === 0`); rootless or non-root host-network containers appear as another UID and are already blocked. Task 3 moves Serve to a `0700`/`0600` Unix socket, which containers cannot reach unless explicitly bind-mounted. |
| **Other tailnet users & shared devices** | HTTPS via Tailscale Serve when Tailscale Grants permit reachability. | **Untrusted by default.** Today rejected if login ≠ `config.tailscale.login` (`server/access.mjs:46`). Task 6 adds explicit per-host `access.roles` (`viewer`/`operator`/`owner`) with default deny. |
| **Cross-origin web pages in owner's browser** | Indirectly via owner's browser toward `127.0.0.1:<port>` or `*.ts.net:8443`. | **Untrusted.** Blocked by `Host`, `Origin`, `Content-Type: application/json`, `X-Server-Token`, `X-Homebase-Host` (Task 5), `CORP`/`COOP`, and strict CSP (`server/index.mjs:124-125`). |
| **Future paired clients (PWA, Apple) & peer hosts** | Direct mesh HTTPS to each host's Serve endpoint; QR/registry pairing. | **Per-host isolated trust.** Clients verify TLS, `hostId`, and role per host; no hub, no wildcard `.ts.net` CORS, and no cross-host credential forwarding. |

### 2.2 Trust boundaries
- **TB-1 — Reverse-proxy transport (`tailscaled` → agent):** Today relies on loopback TCP + `/proc/net/tcp*` UID (`server/access.mjs:9-23,46`), which conflates `tailscaled` with any UID-0 process or `--network host` container. Task 3 replaces this with a dedicated `0600` Unix domain socket inside a `0700` non-symlink owner directory.
- **TB-2 — Browser origin & CSRF boundary:** Enforced by `Host`/`Origin` allowlists (`server/access.mjs:5-6,43,48`), per-process `X-Server-Token` (`server/index.mjs:31,265-266`), JSON content-type and 32 KiB cap (`server/index.mjs:267-268`), security headers (`server/index.mjs:124-125`), and Task 5 `X-Homebase-Host` host binding.
- **TB-3 — Privilege escalation boundary (agent → root):** Non-interactive `sudo -n` via `execFile` (rules probed at `server/sudo.mjs:13`; invoked at `server/machine.mjs:58`, `server/actions.mjs:33`) into root-owned `/usr/local/sbin/homebase-power` (`system/homebase-power:1,307-328`), constrained by `visudo`-validated rules (`system/install-power.py:13-20,33`).
- **TB-4 — External providers & local CLIs:** Agent polls upstream AI usage APIs (`server/ai-limits.mjs:216-267`), Tapo LAN plugs (`server/energy.mjs:44-45`), and local Ollama (`server/index.mjs:91`). Untrusted responses must not hang, crash, or corrupt unrelated panels (Tasks 7–8).
- **TB-5 — Multi-host fleet & offline cache boundary (Stages 2–4):** Each host owns a persistent UUID v4 (`server/identity.mjs`, Task 2). Paired clients isolate state per `hostId`, never replicate secrets, and treat cached snapshots as read-only.

---

## 3. Threat Table

| ID | Threat | Current state (cite file:line) | Mitigation in this plan | Test |
| --- | --- | --- | --- | --- |
| **T-01** | **Forged `Tailscale-User-Login` over loopback TCP** by any UID-0 process, `--network host` container, or same-UID process. | **Vulnerable to UID-0 / host-net containers.** `server/access.mjs:45-46` accepts `uid === 0 \|\| uid === selfUid` over loopback TCP (`server/index.mjs:276`) when `Host === remoteHost` and `tailscale-user-login === owner`; `peerUid` (`server/access.mjs:9-23`) cannot distinguish `tailscaled` from other UID-0 callers. `install.sh:66` points Serve at `http://127.0.0.1:$PORT`. | **Task 3:** Serve forwards to Unix socket `$XDG_RUNTIME_DIR/homebase/serve.sock` (fallback `~/.local/state/homebase/serve.sock`) in a non-symlink `0700` owner dir, socket `0600` (`server/serve-socket.mjs`). Accept identity headers **only** on `transport: 'serve'`; reject **any** `tailscale-*` header and reject `uid === 0` on TCP. Host root (`tailscaled`) is an accepted risk; containers cannot reach the socket unless bind-mounted. Same-UID TCP remains owner-equivalent (§2.1). | `tests/access.test.mjs` |
| **T-02** | **DNS rebinding / unexpected `Host` header** targeting loopback or Serve. | **Mitigated on single TCP listener.** `server/access.mjs:5,29-37,40-43` allows only `localHosts` (`localhost`/`127.0.0.1` on configured port or `5173`) or exact parsed `https://*.ts.net` `remoteHost`; fails closed otherwise (`server/access.mjs:43`). | **Task 3** limits TCP to `localHosts` and requires Serve to match the exact configured `remoteHost`, failing closed when unset. Serve validates the `X-Forwarded-Host` set by tailscaled because tailscaled rewrites `Host` to `localhost` for `unix:` targets, which require Tailscale support unavailable in v1.80.3 and verified in v1.104. | `tests/access.test.mjs` |
| **T-03** | **Cross-origin request forgery (CSRF / cross-origin reads & writes)** from untrusted tabs in the owner's browser. | **Mitigated for same-origin web.** `server/access.mjs:6,48` validates `Origin`; `server/index.mjs:31,147,265-268` enforces `timingSafeEqual` on per-process `X-Server-Token`, `Content-Type: application/json`, and `<= 32 KiB` POST body; `server/index.mjs:124-125` sets `X-Frame-Options: DENY`, `CORP`/`COOP: same-origin`, and strict CSP (`frame-ancestors 'none'`, `connect-src 'self'`). | **Task 3:** Bind `Origin` check per transport (`tcp` → `localOrigins`; `serve` → exact `remoteOrigin`). **Task 5:** Preserve `X-Server-Token`, JSON content-type, and 32 KiB cap on `/api/v1/*` POSTs. **Stage 3:** Web mesh uses exact owner-configured allowed origins only (no wildcards). | `tests/access.test.mjs`, `tests/api-v1.test.mjs` |
| **T-04** | **Cross-host token replay** in a multi-host fleet (misdirected mutation hitting the wrong host). | **Not mitigated.** No persistent `hostId` or host-binding header exists; `server/index.mjs:264-271` checks only `X-Server-Token` on legacy `/api/*` POSTs. | **Task 2 + Task 5:** Persist UUID v4 `hostId` (`server/identity.mjs`) and require `X-Homebase-Host === hostId` on every `/api/v1/*` POST (`server/api-v1.mjs`, `server/index.mjs`), returning HTTP `409 wrong_host` on mismatch. | `tests/api-v1.test.mjs`, `tests/openapi.test.mjs` |
| **T-05** | **Privilege escalation via over-broad role** (shared tailnet user invoking operator/owner controls). | **Not mitigated for multi-user access.** `server/access.mjs:39-49` is binary (owner-only); any authorized caller can reach every route in `server/index.mjs:184-271`. Only a 30-item in-memory `events` ring (`server/index.mjs:36`) exists, with no denial or actor/transport logging. | **Task 6:** Ordered roles `viewer < operator < owner` (`server/authz.mjs`), default deny for unlisted tailnet logins and unknown path/action pairs, enforced server-side on legacy `/api/*` and `/api/v1/*` (`403 forbidden`). Append-only `0600` rotated `audit.jsonl` (`server/audit.mjs`) records every POST and every denied request. Viewers receive the same `token` in status as owners because server-side role checks enforce the authorization boundary. | `tests/authz.test.mjs`, `tests/audit.test.mjs`, `tests/access.test.mjs` |
| **T-06** | **Secret leakage** via API responses, logs, audit trail, exports, or offline caches. | **Partially mitigated.** Config dir/file are `0700`/`0600` (`install.sh:50-55`), unit sets `UMask=0077` (`install.sh:85`), API JSON sets `Cache-Control: no-store` (`server/index.mjs:131`), AI state omits tokens (`server/ai-limits.mjs:311-313,325`), Tapo credentials are never included in the energy API payload (`server/energy.mjs:33-36`), and passwords use stdin only (`server/machine.mjs:41,58`). **Gaps:** `server/index.mjs:259,262,270` echoes `e.message`; no audit field allowlist or offline cache sanitization exists yet. | **Task 2:** Store only salted 16-hex hash of `/etc/machine-id`. **Task 6:** `audit.jsonl` (`0600`) allowlists only `kind, action, id, mount, tool, mode` (<=120 chars), excluding `password` and `path(s)` contents. **Task 8:** Test that persisted AI state contains no tokens. **Stages 3–4:** Exclude credentials, tokens, file contents, terminal output, and full logs from QR/registry exports and offline caches; clear caches on detected revocation. | `tests/audit.test.mjs`, `tests/identity.test.mjs`, `tests/ai-limits.test.mjs` |
| **T-07** | **Root-helper abuse** (escalating via `homebase-power` to arbitrary root commands). | **Mitigated by allowlists; coarse API gating.** `system/homebase-power:1,307-328` uses `python3 -I` with explicit op dispatch, strict regex/path checks (`validate` 37–53, `control_service` 149–157 non-symlink `/etc/systemd/system`, `smart` 206–218, `cleanup` 226–246, `acquire_lock` 101–115 `O_NOFOLLOW`/`0o600`), and root-side owner password re-check (`machine` 172–187). `server/sudo.mjs:13` and `server/machine.mjs:58` use `execFile` (`sudo -n`, no shell) with 5-try/15-min lockout (`server/machine.mjs:15-26,35-66`). `system/install-power.py:13` uses sudoers wildcards `service *` and `smart *`, relying on helper-side arg validation. | **Preserve existing helper allowlists** (no shell, no broadened sudoers rules). **Task 6:** Restrict `POST /api/machine` and `storage` `cleanup` to `owner`, and `power`/`profile`/`service`/`desktop` to `operator`+, with audit entries for all attempts. | `tests/test_power.py`, `tests/machine.test.mjs`, `tests/delete.test.mjs`, `tests/authz.test.mjs` |
| **T-08** | **Identity spoofing or duplicated hosts** after cloning a disk image or reassigning endpoints. | **Not mitigated.** Hosts are identified only by `os.hostname()` (`server/index.mjs:33,105`) and URL; cloned VMs/disks collide silently. | **Task 2 + Task 5:** Persist random UUID v4 in `~/.local/state/homebase/identity.json` (`0600`, atomic write) with `sha256(machineId + ':' + hostId).slice(0, 16)`. Emit `'machine-changed'` on clone/reinstall and `'regenerated'` (preserving corrupt file) on parse failure; expose via `GET /api/v1/identity`. **Stage 3:** Clients flag duplicate `hostId`s and refuse to silently trust a new `hostId` at a saved address. | `tests/identity.test.mjs`, `tests/api-v1.test.mjs` |
| **T-09** | **Misbehaving external provider** (schema change, slow responses, 429/5xx) degrading the agent. | **Partially mitigated.** `server/ai-limits.mjs:10,217-268,302,319-322` has 10s timeouts and a fixed 10-min `backoffUntil` map, but no exponential jitter, no circuit breaker, no schema validator, no health state machine, and `Promise.all` (`server/ai-limits.mjs:343`) has no per-provider catch around `readOne`. `server/energy.mjs:9,42,48` uses a fixed 30s retry. | **Task 7 + Task 8:** Introduce `createIntegration` (`server/integration.mjs`) with per-call `AbortSignal.timeout`, `validate(result)` schema checks (`'schema'`), jittered exponential backoff, circuit breaker (open/half-open), non-throwing `run`, last-known-good snapshots, `healthy`/`degraded`/`stale`/`unavailable` states, and `null` (never `0`) for missing data. Wrap `codex`, `claude`, and `antigravity` independently in `server/ai-limits.mjs`. | `tests/integration.test.mjs`, `tests/ai-limits.test.mjs` |
| **T-10** | **Stale offline data mistaken for live data or used to act** (future PWA / native clients). | **N/A today.** Current web UI is live-only; API JSON sets `Cache-Control: no-store` (`server/index.mjs:131`). | **Stages 3–4 (spec §1, §5):** Bounded (`<=25 MB`) client cache stores timestamped sanitized snapshots only; clients mark cached/stale data (`online`/`unreachable`/`unauthorized`/`incompatible`/`stale`), disable unavailable actions, never queue or replay mutations offline, and show sleeping/shutdown only when independently confirmed. | Planned (Stage 3 PWA / Stage 4 native tests) |

### 3.1 Transport isolation and same-UID rationale (T-01)
- **Why UID 0 on TCP is unsafe:** `server/access.mjs:46` checks `(uid !== 0 && uid !== selfUid)` over loopback TCP (`server/index.mjs:276`). Any root-owned process or `--network host` container running as UID 0 shares the host loopback namespace and can forge `Host: <remoteHost>` and `Tailscale-User-Login: <owner>`.
- **Unix socket anchor (Task 3):** Moving `tailscale serve` from `http://127.0.0.1:$PORT` (`install.sh:66`) to `unix:$XDG_RUNTIME_DIR/homebase/serve.sock` confines remote identity headers to `transport: 'serve'`. `prepareServeSocket` enforces a `0700` owner-owned non-symlink parent directory, removes only stale sockets (never regular files), and `chmod`s the socket to `0600`. TCP rejects UID 0 and rejects any `tailscale-*` header.
- **Why same-UID is owner-equivalent:** Local processes running as the service user already hold OS-level read/write permissions over `~/.config/homebase/config.json`, AI OAuth tokens, `~/.local/state/homebase/`, and the systemd user session, and can talk to the agent on loopback. Treating same-UID TCP as `owner` reflects the real OS boundary while still barring `tailscale-*` headers on TCP so local processes cannot spoof tailnet identities in `audit.jsonl`.

### 3.2 Planned role and audit boundary (T-05, T-06 — Task 6)

| Role | Permitted Operations (Default Deny Otherwise) |
| --- | --- |
| **`viewer`** | Read-only GETs: `status`, `power`, `energy`, `profile`, `advisor`, `desktop`, `machine`, `update`, `alerts`, `traffic`, `ai/limits`, `storage`, plus v1 `identity` and `capabilities`. |
| **`operator`** | All `viewer` GETs, plus GET `storage/{trash,cleanup,item,tree}`; POST `action` (services, agents, desktop, Docker start/stop/restart/logs, tmux create/kill/capture), `alerts`, `traffic/control`, `profile`, `power`, `storage` (`scan`, `cancel`), and `update` (`check`). |
| **`owner`** | All `operator` actions, plus POST `machine` (`reboot`, `poweroff`), `update` (`apply`), and destructive `storage` actions (`cleanup`, `delete-prepare`, `delete`, `delete-prepare-many`, `delete-many`, `trash-restore`, `trash-purge`). |

- **Audit sanitization:** `audit.jsonl` (`0600`, rotated at 1 MiB to `audit.jsonl.1`) records every POST and every access/authz denial. Payload capture is allowlisted to `kind, action, id, mount, tool, mode` (<= 120 chars each); `password`, `path(s)` contents, and all other fields are excluded.
- **Error hygiene & static files:** Handlers must never embed secrets in thrown `Error` messages because `server/index.mjs:259,262,270` echoes `e.message` on HTTP 400. Static file serving enforces containment under `dist/` (`server/index.mjs:155-156`).

### 3.3 Root-helper and deletion safeguards (T-07)
- **Helper hardening:** `system/homebase-power` runs under `python3 -I` (line 1) with explicit command dispatch (lines 307–328), `O_NOFOLLOW`/`0o600` locking (lines 101–115), and root-side owner password re-verification via `unix_chkpwd` (lines 172–187). `server/sudo.mjs:13` caches `sudo -n -l` via `execFile`, and `server/machine.mjs:15-26,35-66` serializes checks with a 5-failure/15-min lockout.
- **Sudoers wildcard note:** `system/install-power.py:13` grants `service *` and `smart *` with sudoers wildcards; safety for those two subcommands depends on `homebase-power`'s argument-count, regex, and non-symlink checks (`system/homebase-power:149-157,206-218,319,323`), which must be preserved unchanged.
- **Deletion guards:** `server/delete.mjs:10-37` blocks `/`, `$HOME`, mountpoints, Homebase paths, symlinks (`realpath`), dpkg-owned files, and open files before `verifyOwnPassword` (`server/index.mjs:53`) confirms removal.

---

## 4. Out of Scope and Accepted Risks

- **Root compromise on the host:** Root can bypass `0700`/`0600` socket and file permissions, impersonate `tailscaled`, read AI OAuth and Tapo credentials directly, or replace `homebase-power`. Protecting the agent from host root is out of scope.
- **Same-UID local compromise:** Untrusted code executing as the Homebase service user is equivalent to the host owner (§2.1, §3.1).
- **Compromised owner Tailscale account, client device, or tailnet control plane:** Tailscale Serve identity headers and Tailscale Grants are the remote authentication and network-reachability trust anchors.
- **Physical access:** Console, disk extraction, or BIOS/BMC access bypasses host OS controls.
- **Browser/OS compromise, cache eviction, and offline revocation lag:** Installed clients cannot verify Tailscale or role revocation while completely offline (mitigated in Stages 3–4 by expiring sensitive snapshots and clearing caches once revocation is observed); browser cache eviction is outside Homebase's control.
- **Public internet exposure:** Explicitly out of scope and prohibited — the agent binds only to `127.0.0.1` (and, after Task 3, the private Serve Unix socket), with no Tailscale Funnel or port forwarding.
- **Local availability DoS:** Beyond the 32 KiB POST body cap (`server/index.mjs:268`) and 5-attempt/15-min password lockout (`server/machine.mjs:15-26`), defending against resource exhaustion by local processes is out of scope.

---

## 5. Security Test Matrix

### 5.1 Threat-to-test mapping

| Threat ID | Test File(s) | Status Today | Security Assertions |
| --- | --- | --- | --- |
| **T-01** | `tests/access.test.mjs` | **File exists; assertions planned** (Task 3) | Reject UID 0 and any `tailscale-*` header on TCP; accept verified login on `serve` transport only; enforce `0700` non-symlink dir, stale-socket check, and `0600` Unix socket mode. |
| **T-02** | `tests/access.test.mjs` | **File exists; assertions planned** (Task 3) | `tcp` allows `localHosts` only; `serve` allows exact `remoteHost` only; fail closed when remote config is unset. |
| **T-03** | `tests/access.test.mjs`, `tests/api-v1.test.mjs` | `access.test.mjs` **exists**; `api-v1.test.mjs` **planned (Task 5)** | Transport-scoped `Origin` denial; `X-Server-Token`, `Content-Type: application/json`, and 32 KiB body limit on legacy and v1 POSTs. |
| **T-04** | `tests/api-v1.test.mjs`, `tests/openapi.test.mjs` | **Planned (Tasks 4–5)** | Require `X-Homebase-Host === hostId` on v1 POST (`409 wrong_host` on missing/wrong host); OpenAPI v1 path/method parity. |
| **T-05** | `tests/authz.test.mjs`, `tests/audit.test.mjs`, `tests/access.test.mjs` | `access.test.mjs` **exists**; `authz`/`audit` **planned (Task 6)** | Full `viewer`/`operator`/`owner` table, unknown route/action/login denied (`403`), audit entries recorded for every POST and denial. |
| **T-06** | `tests/audit.test.mjs`, `tests/identity.test.mjs`, `tests/ai-limits.test.mjs` | `ai-limits.test.mjs` **exists**; `audit`/`identity` **planned (Tasks 2, 6)** | No `password` or raw `path(s)` in `audit.jsonl` (`0600`, rotation); no raw `/etc/machine-id` in `identity.json` (`0600`); no OAuth tokens in persisted AI state (Task 8). |
| **T-07** | `tests/test_power.py`, `tests/machine.test.mjs`, `tests/delete.test.mjs`, `tests/authz.test.mjs` | `test_power.py`, `machine.test.mjs`, `delete.test.mjs` **exist**; `authz.test.mjs` **planned (Task 6)** | Root-helper allowlists & input rejection, password lockout & validation, deletion path guards, and role gating on privileged routes. |
| **T-08** | `tests/identity.test.mjs`, `tests/api-v1.test.mjs` | **Planned (Tasks 2, 5)** | UUID v4 persistence, `0600` mode, `'machine-changed'` detection, corrupt-file `'regenerated'` recovery, concurrent-call deduplication, and `/api/v1/identity` output. |
| **T-09** | `tests/integration.test.mjs`, `tests/ai-limits.test.mjs` | `ai-limits.test.mjs` **exists**; `integration.test.mjs` **planned (Task 7)** | Timeout, schema failure, jittered exponential backoff, circuit open/half-open, `degraded`/`stale`/`unavailable` states, provider isolation, and no `0` for unavailable quota (Tasks 7–8). |
| **T-10** | Stage 3 PWA & Stage 4 Apple suites | **Planned (Stages 3–4)** | Offline cold launch, visible stale state/timestamps, disabled mutations offline, no offline mutation queueing, and `<=25 MB` bounded cache pruning. |

### 5.2 Test file inventory

| Test File | Exists Today? | Scope |
| --- | --- | --- |
| `tests/access.test.mjs` | **Yes** | Loopback UID, Host/Origin, Tailscale identity (rewritten in Task 3 for Unix socket; extended in Task 6 for roles). |
| `tests/ai-limits.test.mjs` | **Yes** | Provider parsers, fallbacks, state persistence without tokens (extended in Task 8 for `createIntegration` health/isolation). |
| `tests/test_power.py` | **Yes** | `system/homebase-power` schema, service/disk/cleanup allowlists, and lockfile safety. |
| `tests/machine.test.mjs` | **Yes** | Password lockout limiter and `machineAction` input validation. |
| `tests/delete.test.mjs` | **Yes** | Protected paths, symlink checks, and safe trash/delete invariants. |
| `tests/identity.test.mjs` | **Planned (Task 2)** | Persistent UUID v4 `hostId`, `0600` permissions, salted machine-id hash, clone/corruption handling. |
| `tests/openapi.test.mjs` | **Planned (Tasks 4–5)** | OpenAPI 3.1 validity, `x-homebase-role` coverage, and v1 router parity. |
| `tests/api-v1.test.mjs` | **Planned (Task 5)** | Envelope/error contracts, `/api/v1/identity`, and `X-Homebase-Host` enforcement. |
| `tests/authz.test.mjs` | **Planned (Task 6)** | Per-route/per-action `viewer`/`operator`/`owner` matrix and default deny. |
| `tests/audit.test.mjs` | **Planned (Task 6)** | `0600` `audit.jsonl`, field allowlisting (no `password`), rotation at `maxBytes`, and write serialization. |
| `tests/integration.test.mjs` | **Planned (Task 7)** | Timeouts, schema validation, jittered backoff, circuit breaker, health states, and fault isolation. |
