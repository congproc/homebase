# Homebase 2.0 — Engineering handoff

Repository: https://github.com/congproc/homebase

## Objective

Evolve the existing single-host Linux dashboard into a lightweight, private, multi-host platform with native Apple clients and offline-capable web access. Extend the existing implementation incrementally; preserve current functionality, security, branding and installation workflow.

## Architecture decisions

- Mesh-first: clients connect directly to independently reachable hosts over Tailscale. No required hub, cloud fallback, public API, Funnel or port forwarding.
- Each Linux host runs the existing lightweight Node.js agent as an unprivileged systemd user service. Keep the restricted Python root helper and zero npm runtime dependencies where practical.
- TrueNAS SCALE: use its supported, versioned API through a restricted adapter, independently reachable when Ubuntu is down. Prefer a NAS-local supported bridge for web access if needed; do not install the generic Linux agent on the NAS OS or depend on Ubuntu as its proxy.
- Web: retain React/Vite; every compatible agent can serve the same frontend. Add an installable offline PWA. A fresh browser requires a reachable frontend host; an existing PWA can launch from its retained cache. No promise of offline availability after browser eviction.
- Apple: shared SwiftUI codebase for iOS, iPadOS and macOS, with platform-appropriate navigation. Bundle UI locally; use URLSession and Keychain. Start with Xcode personal signing; use Ad Hoc distribution for private sharing if required. No App Store publication.
- Windows/Linux clients: PWA first; optional Tauri desktop packaging later. No Electron or mandatory additional service.

## Workstreams

### 1. Agent API and multi-host clients

- Inspect the current repository and tests before changes. Preserve existing endpoints and standalone mode during migration.
- Define OpenAPI 3.1 contracts for identity, capabilities, status, metrics, storage, services, AI, power, events and actions. Introduce `/api/v1/identity` and versioned host-local APIs; clients aggregate by persistent host ID.
- Persist a randomly generated host UUID across upgrades; detect duplicate identities. Include agent/protocol versions, capabilities and timestamps in responses.
- Add a fleet overview, host selector and capability-driven views; reuse existing panels. Each host has independent connection state, timeout, retries and cancellation. One failed host must not block others.
- Use adaptive polling, bounded concurrency, request deduplication and backoff; reuse current collectors and caches. Live metrics every 5 s while viewed; slower background collection. Consider SSE only if justified by measurements.
- Add explicit states: online, unreachable, unauthorized, incompatible and stale; show sleeping/shutdown only when independently confirmed. Do not queue or replay mutations offline.

### 2. Discovery and registration

- Support manual HTTPS MagicDNS endpoint, QR pairing and import/export of a secret-free fleet registry.
- Add `homebase pair` (or equivalent installer/CLI command) to generate a QR containing protocol version, host UUID, display name and HTTPS endpoint; no secrets. Verify certificate, identity and authorization before registering.
- Optional agent-assisted discovery via local `tailscale status --json`: return only authorized candidates, probe with bounded concurrency and require client-side verification. No broad network scans or embedded Tailscale admin tokens. Do not assume iOS can enumerate Tailscale peers directly.
- Persist registrations locally; reconnect automatically. Support endpoint changes, duplicate detection and removal. Never silently trust a different host identity at a saved address.
- Web origins have separate registries/caches; support explicit registry import/export and choose a preferred PWA origin. Do not assume cross-origin storage synchronization.

### 3. Security

- Preserve loopback binding, Tailscale Serve HTTPS, strict origin validation, allowlisted operations and existing privileged-operation safeguards.
- Audit `server/access.mjs`: harden trusted-proxy verification; UID alone does not prove the caller is tailscaled. Reject forged identity headers and fail closed. Test local users, containers and cross-origin requests.
- Use verified Tailscale identities and explicit per-host/per-action roles (owner, operator, viewer). Default deny; enforce server-side for every endpoint. Restrict network reachability with Tailscale Grants. Friends may use separate tailnets or explicitly shared devices.
- For direct web mesh access, use exact owner-configured allowed origins, minimal CORS/preflight rules and compatible CSP; no wildcard trust or blanket `.ts.net` allowance. Bind mutation authorization to identity and target host; preserve CSRF/replay protection and confirmation/password checks. Audit actor, target, action and outcome.
- Keep AI OAuth, Tapo credentials and Linux passwords on their originating hosts. No credential replication. Native integration secrets belong in Keychain; do not persist NAS API keys in browser storage. Use scoped NAS credentials and a supported local bridge if direct browser access cannot be made safe.
- Avoid secret leakage in API responses, logs, exports and caches. Verify TLS normally; no certificate bypass. Clear affected cached data on detected revocation or logout; expire sensitive snapshots because revocation cannot be checked offline.

### 4. External integration reliability

- Extract provider adapters from existing modules (especially `server/ai-limits.mjs`) behind a common detect/capabilities/collect/health contract. Isolate errors and scheduling per provider.
- Prefer documented interfaces: Codex App Server where supported, Claude Code statusline JSON, documented Antigravity interfaces where machine-readable, Ollama REST, Docker API/CLI, TrueNAS versioned API, Tailscale CLI/API. Isolate Tapo KLAP and any unavoidable undocumented endpoints as best-effort adapters.
- Verify actual installed versions and supported fields before replacing working integrations. Preserve feature coverage and fallback paths; avoid unauthorized credential refresh or unnecessary external requests.
- Implement schema validation, timeouts, exponential backoff with jitter, circuit breakers, last-known-good snapshots and fixture-based contract tests. Show source, timestamp and healthy/degraded/stale/unavailable states; never interpret missing quota as zero.
- Separate account-level subscription quotas from host/session metrics; deduplicate shared accounts where identifiable without exposing secrets. Keep polling bounded across hosts; do not sum duplicate quota readings.

### 5. Offline storage and client behavior

- Web: service worker + Cache API for versioned app assets; IndexedDB for data. Cache all essential lazy-loaded routes; validate offline cold launch and atomic updates. Do not blindly cache API responses.
- Apple: bundled UI + SwiftData or SQLite; use app-private storage and Keychain for secrets.
- Target <=25 MB managed offline cache per client for up to five hosts, including PWA assets (native app binary excluded). Measure actual size, enforce bounded writes and prune oldest history first. Browser/OS overhead and eviction are outside the app's control.
- Keep host registry and latest sanitized snapshot per host. Retain live samples in memory for 15 min; persist 1-min aggregates for 24 h, 15-min aggregates for 7 days, hourly aggregates for 30 days, daily AI/energy summaries for 90 days, subject to budget. Store min/max/mean where useful.
- Exclude credentials, tokens, file contents, terminal output, full logs, disk-scan trees and pending commands. Provide cache size, clear-history controls and retention settings.
- Launch from local cache immediately; refresh each host independently. Clearly mark cached data with timestamps, disable unavailable actions, distinguish unreachable from powered off. If Ubuntu is down but NAS reachable, NAS remains live; if all hosts are down, installed clients remain usable in read-only cached mode.

## Delivery order

1. Baseline tests, architecture/API contracts and security threat model.
2. Versioned agent API, host identity, access hardening and integration adapter extraction.
3. Multi-host React UI, pairing/discovery, TrueNAS adapter and bounded offline PWA.
4. Shared SwiftUI Apple client with feature parity prioritized by usage: overview, resources, AI quotas, storage, services and power; then privileged controls.
5. Packaging, private signing instructions, documentation, CI, migration/rollback and end-to-end validation. Widgets, menu bar, optional Tauri and wake relays only after core stability.

## Acceptance criteria

- Existing standalone install, upgrade, root helper and features remain functional; current tests, typecheck, lint and build pass.
- Two independent hosts can be paired, displayed and managed; stopping one does not interrupt the other. Test TrueNAS without Ubuntu online.
- Native app launches with all hosts offline; installed PWA cold-launches with retained cache. Fresh uncached web visit correctly requires an online frontend. Cache stays within budget under sustained use; no secrets or destructive commands persist.
- Unauthorized tailnet users, forged proxy headers, unapproved origins, cross-host/token replay and forbidden role actions are denied. No public listener or unnecessary permissions introduced.
- Provider timeout, expired token, rate limit and schema change degrade only that integration; last-good data is visibly stale. No duplicate account quota totals.
- Test install/update/rollback, host identity persistence, registry import/export and offline-to-online recovery. Document real device testing and any remaining platform limitations.

## Team execution

Assign owners for agent/security, integrations/TrueNAS, web/PWA and Apple clients. Agree on contracts before parallel work; integrate in small reviewable PRs. Use the existing brand, avoid unnecessary dependencies or wholesale rewrites, and record architectural deviations with rationale. Do not claim test or device validation without executing it.
