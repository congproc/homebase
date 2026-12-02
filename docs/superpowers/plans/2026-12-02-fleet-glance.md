# Fleet Glance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A phone-first `/fleet` page, served by every Homebase agent, that shows each registered machine's online state, CPU %, memory % and root-disk %. The browser reads each machine directly through a new `GET /api/v1/summary` that allows only exact, configured page origins.

**Architecture:**
- **Agent:**
  - `server/cors.mjs` holds the pure cross-origin policy: parsing the origin allowlist, the allow decision, the response headers and the fleet CSP.
  - `server/access.mjs` lets an allowed origin through only for the two fleet read paths.
  - `server/index.mjs` wires CORS headers, preflight and the `/fleet` route into the existing `handle()`.
  - The v1 router gains `summary`, built from the agent's existing `snapshot`.
- **Web:** a second Vite entry (`fleet.html` → `src/fleet/`) with no dependency on the dashboard bundle. Its pure state logic lives in `src/fleet/state.mjs` so `node:test` can test it.

**Tech Stack:**
- Agent: Node.js ≥ 22.13 ESM, zero runtime dependencies; tests use `node:test` + `node:assert/strict`.
- Web: React 19 + Vite, TypeScript strict.

**Spec:** `docs/superpowers/specs/2026-12-02-fleet-glance-design.md` (approved). Parent spec: `docs/HOMEBASE-2.0-HANDOFF.md`.

## Global Constraints

- **Runtime:** Node ≥ 22.13. Zero npm runtime dependencies on the agent. React/Vite for the web, reusing the existing look (`app/homebase.css` variables, brand, dark theme).
- **Network:** no new listeners and no public exposure. Remote traffic arrives only via Tailscale Serve on the private socket (`transport === 'serve'`).
- **Cross-origin scope:** only `GET` (and its `OPTIONS` preflight) on **`/api/v1/identity`** and **`/api/v1/summary`**. Every other path and method keeps 2.0 behaviour: cross-origin `Origin` is denied, and POSTs still need same-origin + `X-Server-Token` + `X-Homebase-Host`.
- **`access.allowedOrigins`:** an array of **exact** HTTPS origins (`new URL(x).origin === x`, protocol `https:`). No wildcards, paths or trailing slashes. Default `[]`. Invalid entries are dropped with a `console.warn`.
- **CORS response headers** for an allowed origin on those two paths, on **every** status (200, 403, 404, 500): `Access-Control-Allow-Origin: <origin>`, `Vary: Origin`. **Never** `Access-Control-Allow-Credentials`.
- **Preflight** (`OPTIONS`, allowed origin, those two paths): `204` with `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods: GET`, `Access-Control-Max-Age: 600`, `Vary: Origin`. No allowed headers.
- **`/fleet` CSP:** identical to the global CSP except `connect-src 'self' https://*.<tailnet>:*`. `<tailnet>` is the configured remote origin's hostname minus its first label (e.g. `tail7113f8.ts.net`). It applies only when the remote origin hostname ends in `.ts.net` and the request came over `serve`. Otherwise it is `connect-src 'self'`. The global CSP is unchanged.
- **Summary `data`:** exactly `{displayName, uptime, cpu: {percent}, memory: {percent, used, total}, disk: {percent, used, total, mount: '/'}}`, role **viewer**.
- **Fleet page values:**
  - poll every **10 s** while visible, with a **5 s** timeout per request;
  - pause while hidden, and refresh immediately on becoming visible;
  - stale after **60 s** without a good reading;
  - disk warning at **≥ 85 %**, strong warning at **≥ 95 %**.
- **States and copy:** `online`, `cant-reach`, `not-authorized`, `not-compatible`, `identity-changed`. The can't-reach hint copy is exactly: "Check it's online, running Homebase 2.0, and allows this page (access.allowedOrigins)."
- **Local storage:** registry and snapshots live in `localStorage` under keys **`homebase.fleet.registry.v1`** and **`homebase.fleet.snapshots.v1`**. Only `address, hostId, displayName, label, addedAt` and the snapshot values `{cpu, memory, disk, at}` may be stored: no tokens, no other fields.
- **Labels:** machines are labelled by tailnet name or local label, never by the agent's OS hostname.
- **Commits:** every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never run real `tailscale`, `systemctl`, `sudo`, and never touch the live service.

## Review Focus

1. **Lookalike Origin values** must be denied with no CORS headers: `null`, a trailing slash, another port or scheme, uppercase host, `http:`, or a suffix trick such as `https://cong-home.tail7113f8.ts.net.evil.com`. Test: Task 1, `crossOriginAllowed rejects lookalike origins`.
2. **Allowed origin, but the caller has no role** → readable `403` *with* CORS headers. A non-allowed origin → `403` *without* them. Test: Task 1 unit test, plus the Task 3 socket smoke test.
3. **Cross-origin requests on any other path, or any POST**, must still be denied exactly as in 2.0, even from an allowed origin. Test: Task 3, `allowed origins are refused outside the fleet read paths`.
4. **Corrupt or foreign `localStorage` content** (non-JSON, wrong shape, injected extra fields) must still load the page with the own machine, and never crash. Test: Task 4, `loadRegistry survives corrupt storage`.
5. **A saved machine answering with a different `hostId`** shows no data and must not overwrite the stored snapshot until re-confirmed. Test: Task 4, `identity change blocks data and keeps snapshot`.

---

### Task 1: Cross-origin policy module and `access.allowedOrigins` config

**Files:**
- Create: `server/cors.mjs`
- Modify: `server/config.mjs` (`access` block, ~line 75)
- Modify: `config.example.json` (add `"allowedOrigins": []` inside `access`)
- Modify: `README.md` ("Configuration" and "Access and security model": one bullet each describing `access.allowedOrigins`, exact origins only, used by the fleet page)
- Test: `tests/cors.test.mjs`

**Interfaces:**
- Produces, all in `server/cors.mjs`:
  - `export const FLEET_READ_PATHS = Object.freeze(['/api/v1/identity', '/api/v1/summary'])`
  - `export function parseAllowedOrigins(raw: unknown): readonly string[]`: frozen array; invalid entries dropped with `console.warn('Homebase: ignoring invalid access.allowedOrigins entry')`; non-array → `[]` with a warning (`undefined` → `[]` silently).
  - `export function crossOriginAllowed({method, pathname, origin, allowedOrigins}): boolean`: true only when `method ∈ {'GET','OPTIONS'}`, `FLEET_READ_PATHS.includes(pathname)`, `typeof origin === 'string'`, and `allowedOrigins.includes(origin)` (exact string match).
  - `export function corsHeaders({method, pathname, origin, allowedOrigins}): Record<string,string> | null`: `null` unless `crossOriginAllowed`; otherwise `{'Access-Control-Allow-Origin': origin, 'Vary': 'Origin'}`, plus for `OPTIONS` `{'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '600'}`.
  - `export function fleetConnectSrc({remoteOrigin, transport}): string`: returns `"'self' https://*.<tailnet>:*"` or `"'self'"` per Global Constraints.
- `config.access.allowedOrigins` (frozen `string[]`) is consumed by Task 3.

- [ ] **Step 1: Write failing tests in `tests/cors.test.mjs`**
  - `parseAllowedOrigins keeps exact https origins`: `['https://cong-home.tail7113f8.ts.net:8443']` stays as is.
  - `parseAllowedOrigins drops invalid entries`: these are all dropped:
    - `'https://a.ts.net/'`
    - `'https://a.ts.net/path'`
    - `'http://a.ts.net'`
    - `'https://*.ts.net'`
    - `''`
    - `42`
    - `'not a url'`
    - `'HTTPS://A.TS.NET'` (its `URL.origin` differs from the input)

    A non-array becomes `[]`, and the result is frozen.
  - `crossOriginAllowed rejects lookalike origins`: with the allowlist `['https://cong-home.tail7113f8.ts.net:8443']`, these are all `false` for a GET on `/api/v1/summary`:
    - `'null'`
    - `undefined`
    - `'https://cong-home.tail7113f8.ts.net:8443/'`
    - `'https://cong-home.tail7113f8.ts.net'`
    - `'http://cong-home.tail7113f8.ts.net:8443'`
    - `'https://COng-home.tail7113f8.ts.net:8443'`
    - `'https://cong-home.tail7113f8.ts.net:8443.evil.com'`
  - `crossOriginAllowed only covers the fleet read paths and GET/OPTIONS`:
    - The exact origin on `/api/v1/status`, `/api/v1/storage`, `/api/status`, `/api/v1/summary/x` → `false`.
    - The exact origin with POST or DELETE on `/api/v1/summary` → `false`.
    - GET and OPTIONS on both fleet paths → `true`.
  - `corsHeaders`: GET → exactly `{'Access-Control-Allow-Origin': o, Vary: 'Origin'}`. OPTIONS adds the Methods and Max-Age headers. Disallowed → `null`. No key ever equals `Access-Control-Allow-Credentials`.
  - `fleetConnectSrc`:
    - `{remoteOrigin: 'https://cong-home.tail7113f8.ts.net:8443', transport: 'serve'}` → `"'self' https://*.tail7113f8.ts.net:*"`
    - `transport: 'tcp'` → `"'self'"`
    - `remoteOrigin: undefined` → `"'self'"`
    - `'https://example.com'` → `"'self'"`

- [ ] **Step 2: Run `node --test tests/cors.test.mjs`.** Expected: FAIL (`Cannot find module '../server/cors.mjs'`).
- [ ] **Step 3: Implement `server/cors.mjs`** per the Interfaces. Validate with `new URL(entry)` in try/catch: require `protocol === 'https:'` and `url.origin === entry`.
- [ ] **Step 4: Wire the config.** In `server/config.mjs`, set `access: Object.freeze({roles: parseRoles(...), allowedOrigins: parseAllowedOrigins(file.access?.allowedOrigins)})`. Update `config.example.json` and `README.md` as listed in Files.
- [ ] **Step 5: Run `node --test tests/cors.test.mjs`, then `npm test`.** Expected: PASS; full suite green.
- [ ] **Step 6: Commit** with `git add server/cors.mjs server/config.mjs config.example.json README.md tests/cors.test.mjs` and the message `feat(access): exact cross-origin allowlist for fleet reads`.

---

### Task 2: `GET /api/v1/summary`

**Files:**
- Modify: `server/api-v1.mjs` (add `'summary'` to `V1_GET`; new router dependency `summary`)
- Modify: `server/authz.mjs` (add `'/api/summary'` to `VIEWER_GET`)
- Modify: `server/index.mjs` (pass `summary` into `createV1Router`, ~line 291)
- Modify: `docs/api/openapi.json` (new `GET /api/v1/summary` with `x-homebase-role: viewer`, an envelope-wrapped `Summary` schema, and `403`/`500` responses like `identity`)
- Modify: `docs/api/README.md` (one row for `summary`)
- Test: `tests/api-v1.test.mjs`, `tests/authz.test.mjs`, `tests/openapi.test.mjs`

**Interfaces:**
- Consumes: the existing `createV1Router({...})`, `authorize`, `envelope`.
- Produces:
  - A new `createV1Router` option `summary: () => Promise<SummaryData>`, where `SummaryData = {displayName: string, uptime: number, cpu: {percent: number}, memory: {percent: number, used: number, total: number}, disk: {percent: number, used: number, total: number, mount: '/'} | null}`.
  - `GET /api/v1/summary` → `200 envelope(SummaryData)`. It is consumed by Tasks 4 and 5.

- [ ] **Step 1: Write failing tests**
  - `tests/api-v1.test.mjs`, `summary returns the viewer summary in the envelope`: with the router's `summary` stub returning a fixed object and a viewer actor, assert status 200, `body.data` deep-equals the stub's object, and `body.hostId`/`protocol` are present. Also assert `summary` is not called when authorization denies (actor `{}` → 403 `forbidden`).
  - `tests/authz.test.mjs`: `requiredRole('GET', '/api/summary')` is `'viewer'`.
  - `tests/openapi.test.mjs`: the existing router/role parity tests pick up the new path. Update any count assertions they hold, e.g. the GET operation count increases by 1.
- [ ] **Step 2: Run `node --test tests/api-v1.test.mjs tests/authz.test.mjs tests/openapi.test.mjs`.** Expected: FAIL on the new tests.
- [ ] **Step 3: Implement**
  - **Router:** for `suffix === 'summary'`, after authorization, `return ok(await summary())`.
  - **`server/index.mjs` wiring:** `summary: async () => { if (!snapshot) await collect(); return {...} }`. Map `displayName: identity?.displayName ?? HOSTNAME`, `uptime: snapshot.uptime`, `cpu: {percent: snapshot.cpu}`, `memory: {percent, used, total}` from `snapshot.memory`, and `disk: snapshot.disk ? {...snapshot.disk, mount: '/'} : null`.
  - **Cost:** the summary must not call `getStatusEntry()`. The request path already calls `markViewed()`, which keeps the snapshot fresh.
- [ ] **Step 4: Add the OpenAPI operation and README row; run the same tests, then `npm test`.** Expected: PASS.
- [ ] **Step 5: Commit** the five files and tests with the message `feat(api): v1 summary endpoint for fleet glance`.

---

### Task 3: Wire cross-origin reads, preflight and `/fleet` into the request pipeline

**Files:**
- Modify: `server/access.mjs` (`requestAccess` gains `pathname`, `method`, `allowedOrigins` options)
- Modify: `server/index.mjs` (`handle()`, `serveStatic()`, `SECURITY_HEADERS`)
- Modify: `docs/THREAT-MODEL.md` (cross-origin reads: exact allowlist, two GET paths, no credentials because Tailscale identifies each connection, CSP scope; add the new tests to the test matrix)
- Test: `tests/access.test.mjs`

**Interfaces:**
- Consumes: from Task 1, `crossOriginAllowed`, `corsHeaders`, `fleetConnectSrc` and `config.access.allowedOrigins`.
- Produces:
  - `requestAccess(headers, {transport, uid, …, pathname, method, allowedOrigins = config.access.allowedOrigins})`. On `serve`, the final origin check becomes: deny `'Origin denied'` unless `origin === undefined || origin === remoteOrigin || crossOriginAllowed({method, pathname, origin, allowedOrigins})`. TCP is unchanged.
  - The `/fleet` route serves `dist/fleet.html` (built in Task 5).

- [ ] **Step 1: Write failing tests in `tests/access.test.mjs`**
  - `allowed origins may read the fleet paths over serve`: an owner on serve, with `Origin: https://other.tail7113f8.ts.net:8443` in `allowedOrigins`, `GET /api/v1/summary` → allowed. The same for `/api/v1/identity`.
  - `allowed origins are refused outside the fleet read paths`: the same origin is denied `'Origin denied'` on:
    - `GET /api/v1/status`
    - `POST /api/v1/action`
    - `GET /api/status`
    - `OPTIONS /api/v1/status`
  - `non-allowed origins stay denied on the fleet paths`: a different origin → `'Origin denied'`.
  - `the role check still applies to allowed origins`: a login with no role, from an allowed origin, on `GET /api/v1/summary` → denied `'Access requires your authorized Tailscale account'`.
  - `TCP ignores allowedOrigins`: local TCP with that origin → `'Origin denied'`.
- [ ] **Step 2: Run `node --test tests/access.test.mjs`.** Expected: FAIL on the new tests.
- [ ] **Step 3: Implement `requestAccess` changes** per Interfaces.
- [ ] **Step 4: Implement in `server/index.mjs`**
  - **CORS headers.** At the top of `handle()`, when `transport === 'serve'`, compute `cors = corsHeaders({method, pathname, origin: req.headers.origin, allowedOrigins: config.access.allowedOrigins})`. If non-null, `res.setHeader` each entry before anything else, so every later `writeHead` (200, 403, 404, 500) carries them. `writeHead` merges headers that were already set.
  - **Preflight.** If `cors` is set and `method === 'OPTIONS'`, reply `204` with an empty body right after `requestAccess` passes the host checks: call `requestAccess` first. On denial, reply as today, so the 403 still carries the CORS headers. Do not audit preflights.
  - **`requestAccess` call.** Pass `pathname` and `method` into it.
  - **`/fleet` route.** When `pathname` is `/fleet` or `/fleet.html` and the request is not under `/api`, serve `dist/fleet.html` with `Content-Security-Policy` equal to the global CSP but `connect-src` replaced by `fleetConnectSrc({remoteOrigin: config.tailscale.origin, transport})`. Implement this as an optional `headers` override argument on `serveStatic(res, req, pathname, headers = {})`, merged after `SECURITY_HEADERS`. Build the CSP string from one shared template so the two never drift.
  - **Unchanged headers.** `Cross-Origin-Resource-Policy: same-origin` stays. It does not affect CORS-mode fetches.
- [ ] **Step 5: Run `npm test`.** Expected: PASS.
- [ ] **Step 6: Socket smoke test** (no Tailscale involved). Start a throwaway agent with a temp home and a private socket:

  ```bash
  T=$(mktemp -d); mkdir -p $T/cfg $T/run
  echo '{"port":18987,"access":{"allowedOrigins":["https://peer.tail7113f8.ts.net:8443"],"roles":{"viewer@example.com":"viewer"}}}' > $T/cfg/config.json
  HOME=$T XDG_RUNTIME_DIR=$T/run HOMEBASE_CONFIG=$T/cfg/config.json HOMEBASE_PORT=18987 \
    HOMEBASE_TAILSCALE_ORIGIN=https://me.tail7113f8.ts.net:8443 HOMEBASE_TAILSCALE_LOGIN=owner@example.com \
    HOMEBASE_SERVE_SOCKET=$T/run/s.sock node server/index.mjs & sleep 3
  H='-H x-forwarded-host:me.tail7113f8.ts.net:8443 -H host:localhost'
  curl -s -D- -o /dev/null --unix-socket $T/run/s.sock $H -H tailscale-user-login:owner@example.com -H origin:https://peer.tail7113f8.ts.net:8443 http://x/api/v1/summary | grep -iE '^HTTP|access-control|vary'
  curl -s -D- -o /dev/null --unix-socket $T/run/s.sock $H -H tailscale-user-login:nobody@example.com -H origin:https://peer.tail7113f8.ts.net:8443 http://x/api/v1/summary | grep -iE '^HTTP|access-control'
  curl -s -D- -o /dev/null --unix-socket $T/run/s.sock $H -H tailscale-user-login:owner@example.com -H origin:https://evil.tail7113f8.ts.net:8443 http://x/api/v1/summary | grep -iE '^HTTP|access-control'
  curl -s -D- -o /dev/null --unix-socket $T/run/s.sock $H -H tailscale-user-login:owner@example.com -H origin:https://peer.tail7113f8.ts.net:8443 http://x/api/v1/status | grep -iE '^HTTP|access-control'
  curl -s -D- -o /dev/null -X OPTIONS --unix-socket $T/run/s.sock $H -H tailscale-user-login:owner@example.com -H origin:https://peer.tail7113f8.ts.net:8443 http://x/api/v1/summary | grep -iE '^HTTP|access-control'
  curl -s -D- -o /dev/null --unix-socket $T/run/s.sock $H -H tailscale-user-login:owner@example.com http://x/fleet | grep -i content-security
  kill %1; rm -rf $T
  ```

  Expected, in order:
  1. `200` with `Access-Control-Allow-Origin: https://peer…` and `Vary: Origin`.
  2. `403` with `Access-Control-Allow-Origin`.
  3. `403` with no `access-control` line.
  4. `403` with no `access-control` line.
  5. `204` with `Access-Control-Allow-Methods: GET`.
  6. CSP containing `connect-src 'self' https://*.tail7113f8.ts.net:*`. Once Task 5 has built `dist/fleet.html` it will be that file; before Task 5, `/fleet` falls back to `index.html` but must still carry the fleet CSP.

  Record the output in the task report.
- [ ] **Step 7: Update `docs/THREAT-MODEL.md`** as listed in Files.
- [ ] **Step 8: Commit** `server/access.mjs server/index.mjs docs/THREAT-MODEL.md tests/access.test.mjs` with the message `feat(access): allow exact-origin fleet reads, preflight and /fleet CSP`.

---

### Task 4: Fleet state logic (pure, tested)

**Files:**
- Create: `src/fleet/state.mjs` (no DOM, no React, no `fetch`; every input passed in)
- Create: `src/fleet/state.d.mts` (TypeScript declarations for the exports below)
- Modify: `eslint.config.mjs` (add `'src/**/*.mjs'` to the existing `.mjs` files block)
- Test: `tests/fleet-state.test.mjs`

**Interfaces:**
- Produces, consumed by Task 5:
  - `export const REGISTRY_KEY = 'homebase.fleet.registry.v1'`, `export const SNAPSHOT_KEY = 'homebase.fleet.snapshots.v1'`, `export const POLL_MS = 10000`, `export const TIMEOUT_MS = 5000`, `export const STALE_MS = 60000`.
  - `type Machine = {address: string, hostId: string, displayName: string, label: string | null, addedAt: number}`. `address` is a lowercase `host[:port]` with no scheme or path.
  - `export function normalizeAddress(input: string): string | null`. Accepts `host`, `host:port` or `https://host[:port][/]`. Returns a lowercase `host[:port]`, or `null` for anything else (paths, other schemes, empty strings).
  - `export function loadRegistry(storage: {getItem(k): string|null}): Machine[]`. Never throws. Drops malformed entries. Keeps only the five `Machine` fields.
  - `export function saveRegistry(storage, machines: Machine[]): void`
  - `export function addMachine(machines, machine): Machine[]`. Rejects duplicates by `address` or `hostId` with `Error('Already added')`.
  - `export function removeMachine(machines, address): Machine[]`, `export function renameMachine(machines, address, label: string|null): Machine[]`
  - `export function classify(result: {ok: true, status: 200, body: any} | {ok: false, status?: number}, saved: Machine | null): {state: 'online'|'cant-reach'|'not-authorized'|'not-compatible'|'identity-changed', data?: SummaryData, newHostId?: string}`. The mapping:

    | Input | Result |
    |---|---|
    | Network error or timeout (no status) | `cant-reach` |
    | 403 | `not-authorized` |
    | Other 4xx/5xx, or a 200 body without a valid envelope | `not-compatible` |
    | 200 with `body.hostId !== saved.hostId` (when `saved` exists) | `identity-changed` with `newHostId`, no `data` |
    | Otherwise | `online` with `data = body.data` |

  - `export function loadSnapshots(storage): Record<string, {cpu: number, memory: number, disk: number|null, at: number}>` (never throws), `export function saveSnapshot(storage, hostId, values)`, `export function clearSnapshot(storage, hostId)`
  - `export function isStale(at: number, now: number): boolean` (`now - at > STALE_MS`)
  - `export function diskLevel(percent: number|null): 'ok'|'warn'|'critical'` (`warn` at ≥ 85, `critical` at ≥ 95)
  - `export const CANT_REACH_HINT = "Check it's online, running Homebase 2.0, and allows this page (access.allowedOrigins)."`

- [ ] **Step 1: Write failing tests in `tests/fleet-state.test.mjs`**, with an in-memory storage stub:
  - `normalizeAddress`:
    - `'Cong-Chan-Linux.tail7113f8.ts.net:8443'` → lowercase.
    - `'https://x.ts.net:8443/'` → `'x.ts.net:8443'`.
    - `'http://x'`, `'x.ts.net/api'`, `''`, `'a b'` → `null`.
  - `loadRegistry survives corrupt storage`: `'{'`, `'42'`, `'[{"address":1}]'`, `null` → `[]`. An entry with an extra `token` field loads without that field.
  - `addMachine rejects duplicates by address or hostId`.
  - `classify maps results to states`: one case per row in the Interfaces table, including a 200 body missing `data` → `not-compatible`.
  - `identity change blocks data and keeps snapshot`: classify a 200 with a new `hostId` → `identity-changed` and no `data`. A snapshot saved for the old `hostId` is unchanged afterwards (the caller does not save on this state; assert `loadSnapshots` still holds the old value).
  - `isStale`: `at = 0` with `now = 60000` → false; with `now = 60001` → true.
  - `diskLevel`: `84.9` → `ok`; `85` → `warn`; `94.9` → `warn`; `95` → `critical`; `null` → `ok`.
  - `saveRegistry/loadSnapshots store only the allowed fields` (Global Constraints).
- [ ] **Step 2: Run `node --test tests/fleet-state.test.mjs`.** Expected: FAIL (module missing).
- [ ] **Step 3: Implement `src/fleet/state.mjs` and `src/fleet/state.d.mts`; update `eslint.config.mjs`.**
- [ ] **Step 4: Run `node --test tests/fleet-state.test.mjs && npm run lint && npm run typecheck`.** Expected: PASS.
- [ ] **Step 5: Commit** `src/fleet/state.mjs src/fleet/state.d.mts eslint.config.mjs tests/fleet-state.test.mjs` with the message `feat(fleet): pure registry, state and snapshot logic`.

---

### Task 5: Fleet page UI, Vite entry, dashboard link and docs

**Files:**
- Create: `fleet.html` (same `<head>` metadata pattern as `index.html`, title `Homebase · Fleet`, script `/src/fleet/main.tsx`)
- Create: `src/fleet/main.tsx`, `src/fleet/FleetPage.tsx` (and small components or CSS under `src/fleet/` as needed)
- Modify: `vite.config.ts` (`build.rollupOptions.input = {main: 'index.html', fleet: 'fleet.html'}`)
- Modify: `app/page.tsx` (a "Fleet" link to `/fleet` in the top bar `<header className="topbar">`, ~line 252)
- Modify: `README.md` (a "Fleet view" section: what it shows, opening `https://<host>:8443/fleet`, adding a machine, the `access.allowedOrigins` entry each other machine needs, and opening it from one machine; the Rollout steps from the spec)
- Modify: `dist/` (committed build output; run `npm run build`)

**Interfaces:**
- Consumes: everything Task 4 produces, plus `GET /api/v1/summary` and `GET /api/v1/identity` (Task 2).

**Behaviour, all from the spec:**
- **Own machine.** The first card is always the page's own machine, fetched same-origin with the relative `/api/v1/summary`. On first load it is pinned to the `hostId` from `/api/v1/identity`.
- **Other machines** come from `loadRegistry(localStorage)`. Each fetches `https://<address>/api/v1/summary` with `{mode: 'cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS)}`.
- **Independent cards.** Each card has its own timer and request; one card's failure or slowness never delays another. Use `Promise` per card, not `Promise.all`.
- **Polling:** every `POLL_MS` while `document.visibilityState === 'visible'`. On `visibilitychange` to visible, refresh all cards immediately. There is also a manual ⟳ button.
- **What each card shows:**
  - Its label: the local label, else the address's first DNS label.
  - A state dot.
  - The values `CPU n% · Mem n% · Disk n%`, with a ⚠ or strong style from `diskLevel`.
  - When stale or not online, the last snapshot greyed with "last seen HH:MM".
  - For `cant-reach`, the `CANT_REACH_HINT`.
  - For `identity-changed`, the old and new short IDs (first 8 characters) and a "Trust the new one" button. That button updates the pinned `hostId` and calls `clearSnapshot`.
- **Snapshots:** save one on every `online` result with `saveSnapshot`. Show the stored snapshots immediately on load, before any fetch completes.
- **Add machine:**
  1. Input an address, then `normalizeAddress`.
  2. Fetch `/api/v1/identity` at that address. On success, show `displayName · host ID abcd1234` with a Save button that calls `addMachine` and `saveRegistry`.
  3. On `cant-reach`, show `CANT_REACH_HINT` plus the exact entry to add on that machine: `"access": {"allowedOrigins": ["<location.origin>"]}`.
- **Remove and rename** per card (small menu or buttons).
- **Opened locally:** when `location.protocol === 'http:'`, show only the own machine and the note "Open the fleet page through your tailnet address to see other machines."
- **Navigation:** tapping a card opens `https://<address>/` in the same tab; for the own card, `/`. A link back to "This machine's dashboard" goes to `/`.
- **Size:** the fleet bundle must not import `app/page.tsx` or the dashboard panels.

- [ ] **Step 1: Implement `fleet.html`, `src/fleet/main.tsx`, `src/fleet/FleetPage.tsx` and the `vite.config.ts` input** per the behaviour above.
- [ ] **Step 2: Add the "Fleet" link in `app/page.tsx` and the README section.**
- [ ] **Step 3: Run `npm run typecheck && npm run lint && npm run build`.** Expected: all pass.
  - `ls dist/fleet.html` exists.
  - `grep -L "UsagePanel\|StoragePanel" dist/assets/fleet-*.js` lists the fleet chunk, proving it doesn't contain dashboard panels.
  - Record the fleet JS and CSS gzip sizes from Vite's output in the report.
- [ ] **Step 4: Manual check against a throwaway agent.** Rerun the Task 3 Step 6 setup without the `kill` line, and use `curl --unix-socket … http://x/fleet` to confirm it serves `dist/fleet.html` (body contains `src="/assets/fleet-`). Record the result. Browser behaviour is verified after release on the real phone (spec Rollout).
- [ ] **Step 5: Run `npm test`.** Expected: PASS.
- [ ] **Step 6: Commit** with `git add fleet.html src/fleet vite.config.ts app/page.tsx README.md dist` and the message `feat(fleet): phone-first fleet glance page`.
