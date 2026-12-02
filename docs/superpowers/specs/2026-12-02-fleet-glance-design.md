# Fleet glance: see all machines from a phone (Homebase 2.0, Stage 3a/3b, first slice)

**Status:** design, awaiting approval
**Spec:** [Homebase 2.0 handoff](../../HOMEBASE-2.0-HANDOFF.md) (binding); builds on the 2.0 foundation (v2.0.0)

## Intent

The owner wants to **glance at all of their machines from their phone**. "Are my machines OK?" should be answered on one screen instead of opening three dashboards. For each machine they check four things: **online or not, CPU, memory, disk space**. Deeper management stays where it is today: tapping a machine opens that machine's own Homebase dashboard, which already works on phones.

This is the first slice of Stage 3. It delivers the multi-host overview and the simplest form of adding a host. It deliberately does **not** rework every panel for multi-host use.

## The fleet

| Tailnet name | What it is | State today |
|---|---|---|
| `cong-home` (local hostname `cong-chan-linux`) | this server | Homebase 2.0.0, Serve on the private socket |
| `cong-chan-linux` (local hostname `sts-linux`) | second Linux machine | Homebase **1.17.0**, needs the 2.0 upgrade and its one-time sudo step |
| `truenas-scale` | TrueNAS SCALE | no Homebase; HTTPS uses the factory self-signed cert (`CN=localhost`) |

Machines are labelled by **tailnet name** everywhere, because the local hostnames are confusing: this server's hostname is the other machine's tailnet name.

## Goals
- A phone-first **fleet page** with one card per registered machine showing: an online state, CPU %, memory %, and disk-space % of the root filesystem.
- Each card loads **independently**: a slow or dead machine shows its state while the others stay live. One failure never blocks the page.
- Explicit card states:
  - **online**;
  - **can't reach**: down, not on 2.0, or not allowing this page. A browser can't tell these apart cross-origin, so the card says which to check;
  - **not authorized**: a 2.0 machine that allows this page, but you have no role there;
  - **not compatible**: any other readable error;
  - **stale**: last good values greyed, with the time they were read.
- **Tap a card** to open that machine's own dashboard in the same tab (its own origin, so its existing panels and protections work unchanged).
- **Add a machine** by typing its tailnet address (e.g. `cong-chan-linux.tail7113f8.ts.net:8443`). The page verifies it first: HTTPS with a normal certificate check, then `GET /api/v1/identity` succeeds, and the host ID and display name are shown before saving. Remove and rename (local label) are supported.
- **Identity pinning:** a saved machine is stored with its host ID. If a different host ID ever answers at that address, the card says so and shows no data until the owner re-confirms. A machine is never silently trusted under a new identity (spec §2).
- **Last-known values** are kept on the phone so the page shows something immediately and on a flaky network, clearly marked with their time.

## Non-goals (this slice)
- Multi-host versions of the existing panels (storage, services, power, AI limits…) and any cross-host **actions**. The fleet page is read-only.
- QR pairing, agent-assisted discovery via `tailscale status`, and registry import/export. These are later 3b slices.
- The TrueNAS adapter (3c). The NAS is not a card in this slice. It needs a valid certificate for its tailnet name first (e.g. Tailscale Serve on the NAS), because certificate checks are never bypassed.
- The full offline PWA (3d: service worker, IndexedDB, 25 MB budget). This slice keeps only the small last-known snapshot.
- Upgrading `cong-chan-linux` to 2.0. That is an operational step on that machine (the owner's sudo), done separately, not code.

## Anti-goals (a failure even if it "works")
- Any form of hub: the page must not depend on one machine relaying another's data.
- Weakening 2.0's security: no wildcard origin trust, no blanket `*.ts.net` allowance on the server, no cross-origin mutations, no credentials or tokens in cross-origin responses or on the phone.
- A heavy page: it must open fast on a phone over the tailnet, so no full dashboard bundle and no big status payload per card.

## Approaches considered
- **A. Fleet page talks to each machine directly (chosen).** Any 2.0 agent serves the fleet page. The phone's browser fetches a small summary from each machine. Each machine accepts that cross-origin read only from exact, owner-configured page origins, and Tailscale identifies the user on every connection, so 2.0 roles apply per machine. Matches the spec's mesh-first, no-hub design.
- **B. One machine collects for the others.** Rejected: it makes that machine a hub (down means nothing shows), and the other machines would see the collecting machine's identity instead of the user's, which breaks per-user roles.
- **C. Wait for the native app (Stage 4).** Rejected for now: the most work, and no glance until then.

## Design (decided parts)

### 1. Summary endpoint (agent)
- New `GET /api/v1/summary`, role **viewer**, in the v1 envelope (`protocol`, `hostId`, `agentVersion`, `generatedAt`, `data`).
- `data`: `{displayName, uptime, cpu: {percent}, memory: {percent, used, total}, disk: {percent, used, total, mount: "/"}}`. CPU is the agent's current sampled CPU %. Disk is the root filesystem (`statfs('/')`, as the existing `status.disk`). Nothing else: no processes, history, sessions, tokens or paths beyond `/`.
- It must be **cheap**: it reuses already-collected values or cached probes, and never triggers the full status collection.
- Added to `docs/api/openapi.json` with `x-homebase-role: viewer`, and to the v1 router's GET list. The role table and the authz tests are updated.

### 2. Cross-origin read access (agent)
- New config `access.allowedOrigins`: a list of **exact** HTTPS origins (scheme + host + port) whose pages may read this agent's fleet endpoints. Default `[]`. Each entry is validated (https, no path, no wildcard). Documented in README and `config.example.json`.
- Cross-origin access applies **only** to `GET /api/v1/identity` and `GET /api/v1/summary`. For those, when `Origin` exactly matches an allowed origin (or is this agent's own remote origin), the agent:
  - passes the origin check in `server/access.mjs` that today denies any non-matching `Origin` on the serve transport;
  - responds with `Access-Control-Allow-Origin: <that origin>` and `Vary: Origin`;
  - does not send `Access-Control-Allow-Credentials`. No cookies are used: Tailscale identifies the caller per connection.
- For an allowed origin, the CORS headers go on **every** response to those two paths, including the 403 role denial ("not authorized") and the 500 "identity unavailable". This lets the page read the status and show the right card state. Responses to non-allowed origins carry no CORS headers, so the browser reports them as a network failure. *(Builder-check call: the allowlist check moves ahead of role resolution for these two paths, so the agent knows whether to attach headers to a denial.)*
- `OPTIONS` preflight is answered only for those two paths and only for allowed origins: `Access-Control-Allow-Methods: GET`, no extra headers. The page sends simple GETs with no custom headers, so preflight is normally not triggered.
- Every other path and method keeps today's behaviour: cross-origin `Origin` is denied, and POSTs still require same-origin, the token and host binding.
- Denials are audited as today (actor, path, outcome). Allowed cross-origin reads are not audited (GETs never are).
- The threat model gets a short update covering cross-origin reads, exact allowlists, and why no credentials are needed.

### 3. Fleet page (web)
- Served by every 2.0 agent at **`/fleet`**, as a separate, small Vite entry that does not load the full dashboard bundle. It uses the existing look (brand, CSS variables, light/dark), a mobile-first layout and a single column on phones.
- **Content-Security-Policy** for `/fleet` only: `connect-src 'self' https://*.<tailnet>.ts.net:*`, where `<tailnet>` is derived from this agent's own configured remote origin (e.g. `tail7113f8.ts.net`). This is browser-side only and limited to the owner's own tailnet. The server-side trust is still the exact per-machine allowlist. If no remote origin is configured, `connect-src 'self'`.
- **Registry** (which machines to show) is stored in the phone browser's `localStorage` for that page origin: `[{address, hostId, displayName, label, addedAt}]`. The page origin's own machine is always included first, without being added.
- **Polling:** each card fetches `GET https://<address>/api/v1/summary` independently, with a 5 s timeout. It refreshes every **10 s while the page is visible**, pauses when hidden, and refreshes immediately on becoming visible again or on a pull or refresh tap.
- **The page's own machine** is fetched **same-origin** with relative URLs (`/api/v1/summary`). It needs no allowlist entry and no CSP exception, and works even with `allowedOrigins` empty. Its host ID is pinned too. *(builder-check call)*
- **State per card.** A browser exposes a cross-origin response only when that machine sends CORS headers for this page. So a machine on 1.17, a machine that doesn't list this page in `allowedOrigins`, and a machine that is down all look identical to the page. The states are therefore:

  | Result | State shown |
  |---|---|
  | OK | online |
  | 403 (readable: 2.0 machine that allows this page, but you have no role there) | not authorized |
  | Readable 404 or 5xx | not compatible (with the status) |
  | Network error, CORS refusal or timeout | **can't reach**, with the hint "check it's online, running Homebase 2.0, and allows this page (`access.allowedOrigins`)" |
  | `hostId` differs from the saved one | identity changed (no data shown) |
  | Last good reading older than 60 s | stale (greyed, with time) |

  *(builder-check call: "needs Homebase 2.0" can't be detected cross-origin, so it is folded into the "can't reach" hint.)*

- **Warnings:** disk ≥ 85 % shows ⚠, ≥ 95 % shows a strong warning. Memory and CPU have no warnings in this slice.
- **Last-known snapshot** per machine (only the four values, `hostId`, `displayName` and time) is kept in `localStorage`. It is shown instantly on open, before fresh data arrives.
- **Add-machine flow:**
  1. Type the address.
  2. The page fetches `/api/v1/identity`, then shows "<displayName> · host ID abcd…". A certificate failure shows "certificate not valid for this name", with no bypass.
  3. Save.
  4. If the identity check fails with "can't reach", the page shows the exact `access.allowedOrigins` entry to add on that machine (this page's origin), alongside the other two causes: the machine is down, or not on 2.0.
- **Entry point:** a small "Fleet" link in the existing dashboard header leads to `/fleet`. The fleet page links back to "this machine's dashboard".
- **Serving `/fleet`:** same access rules as the dashboard itself (any transport and role that can open the dashboard can open `/fleet`; the data on it is still role-checked per machine). The CSP is **per route**: only `/fleet` gets the widened `connect-src`, and the global headers stay as they are. When `/fleet` is opened on `http://127.0.0.1` (local TCP), `connect-src` stays `'self'`. The page then shows only this machine, with the note "open the fleet page through your tailnet address to see other machines". *(builder-check call)*
- **Re-confirming a changed identity:** the card shows the old and new short host IDs. "Trust the new one" replaces the pinned ID and **clears** that machine's last-known snapshot. *(builder-check call)*
- **Which page origin to allow:** a machine must list, in `access.allowedOrigins`, the origin of every fleet page you open that should show it. Recommended practice: **always open the fleet page from one machine** (here `cong-home`). Then each other machine needs one entry, and `cong-home` needs none for itself. *(builder-check call; README will say this)*

Text sketch:
```
Homebase · Fleet                    ⟳
┌───────────────────────────────┐
│ ● cong-home          online   │
│ CPU 12%  Mem 41%  Disk 63%    │
├───────────────────────────────┤
│ ● cong-chan-linux    online   │
│ CPU 4%   Mem 22%  Disk 88% ⚠  │
├───────────────────────────────┤
│ ○ some-host       unreachable │
│ last seen 14:02 (greyed)      │
└───────────────────────────────┘
 + Add machine
```

## Constraints
- Node ≥ 22.13, zero npm runtime dependencies on the agent. React/Vite for the web, reusing existing components and styles.
- No new listeners and no public exposure. Everything stays behind Tailscale Serve on the private socket.
- Existing single-host dashboard, legacy `/api/*`, roles, audit and all current tests keep working.
- Tests: node:test for the agent (summary contents and role, the CORS allowlist on the two paths only, preflight, denial elsewhere, config validation), and unit tests for the fleet page's state logic (state mapping, identity pinning, stale timing, registry storage).

## Rollout (operational, owner-driven)
1. Release this as 2.1.0. Install it on `cong-home` (already 2.0).
2. Upgrade `cong-chan-linux` from 1.17 to 2.x from a terminal on that machine (one-time sudo for Serve).
3. On each machine, set `access.allowedOrigins` to the other machine's fleet page origin (e.g. on `cong-chan-linux`: `["https://cong-home.tail7113f8.ts.net:8443"]`).
4. On the phone, open `https://cong-home.tail7113f8.ts.net:8443/fleet` and add `cong-chan-linux`.

## Left to the builder
- Exact component structure, file names, and how the second Vite entry is wired.
- The visual details of cards within the existing design language.
- Where CPU % comes from internally, as long as the endpoint is cheap.
- Whether `/fleet` is a separate HTML entry or a lazily loaded route, provided the phone does not download the full dashboard bundle.
