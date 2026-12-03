# Private Signing, Real-Device Verification & Platform Limitations

This document covers private Apple signing for Stage 4 clients (no App Store distribution), real-device validation checklists for PWA and fleet access, and current platform limitations.

---

## 1. Private Apple Signing (iOS / iPadOS / macOS — Stage 4)

Homebase Apple clients are designed for **private distribution only** (no App Store publication).

### Option A: Personal Xcode Signing (free Apple ID — personal devices)
1. Open the Xcode workspace on macOS and select your personal Apple ID under **Xcode → Settings → Accounts**.
2. Set a unique private bundle identifier (e.g. `com.<your-handle>.homebase`) across the shared iOS/iPadOS/macOS targets and enable **Automatically manage signing**.
3. Enable the **Keychain Sharing** capability (required for storing per-host credentials/integration secrets in Keychain; never store secrets in `UserDefaults` or SwiftData).
4. Connect your iPhone/iPad via USB (or build locally for macOS) and run directly from Xcode.
   - *Limitation:* Free personal signing certificates expire every **7 days** and require re-deploying from Xcode.

### Option B: Apple Developer Program — Ad Hoc / Direct Distribution (1-year validity, private sharing)
1. Register each target iPhone/iPad UDID in your Apple Developer portal (for macOS, use Developer ID signing + notarization or local development signing).
2. Create an **Ad Hoc** provisioning profile matching your private bundle ID and registered UDIDs.
3. Archive in Xcode (**Product → Archive → Distribute App → Custom → Release Testing / Ad Hoc**) to produce a signed `.ipa`.
4. Install privately via Apple Configurator, Xcode Devices & Simulators, or a private tailnet-only manifest.

### Apple Client Security Requirements
- Connect directly to each host over Tailscale HTTPS (`URLSession` with standard ATS / TLS certificate validation — never bypass certificate checks).
- Never store API keys or tokens in plain files, SwiftData, or UserDefaults; keep them in Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
- Enforce the same **≤ 25 MB** bounded cache budget (excluding app binary) and purge host cache immediately on `403`.

---

## 2. Real-Device Verification Checklist

*Note: Automated tests in this repository (`npm test`, including `tests/e2e-validation.test.mjs`) validate server/bridge/client logic, Serve Unix sockets, CORS, RBAC, offline rollups, and service worker guards on Linux. Real physical-device checks below must be executed manually on actual hardware before claiming device sign-off.*

| Area | Manual check on real device | Expected result |
| --- | --- | --- |
| **iOS Safari / PWA install** | Open `https://<hub>.<tailnet>.ts.net:8443/fleet` on iPhone Safari, tap **Share → Add to Home Screen**, launch from Home Screen. | Opens `/fleet` standalone; topbar fits cleanly at ~360 px; cross-origin cards load live via Tailscale Serve. |
| **PWA offline cold launch** | Load `/` and `/fleet` online once, turn on Airplane Mode, force-quit and relaunch the installed PWA. | App shell cold-launches from `/sw.js` cache; last-known snapshots display with timestamps; all action buttons are disabled. |
| **Fresh uncached visit offline** | Open a new private browser tab with no prior cache while hosts are unreachable. | Fails cleanly (as expected; a fresh browser requires a reachable frontend host). |
| **TrueNAS without Ubuntu** | Stop `homebase.service` on Ubuntu (or shut Ubuntu down); open `https://<truenas>.<tailnet>.ts.net:8443/fleet` on phone. | TrueNAS card and full TrueNAS dashboard remain live; Ubuntu shows as unreachable/stale. |
| **Revocation purge** | Remove a viewer login from `access.roles` on a host while cached data exists in the browser, then refresh online. | Host returns `403`; client clears cached snapshot and IndexedDB entries for that host immediately. |
| **Registry transfer** | Export registry JSON on desktop, import on phone; verify tampered `hostId` import is rejected. | Clean import restores all hosts without secrets; mismatched `hostId` at an existing address is flagged as a conflict and never silently overwritten. |

---

## 3. Documented Platform Limitations

- **Browser offline eviction:** Safari/iOS and mobile browsers may evict service worker caches or IndexedDB after prolonged inactivity (e.g., Safari's 7-day script-writable storage eviction when not installed as a Home Screen PWA). Homebase does not promise offline retention after OS/browser eviction.
- **Cross-origin TLS error visibility:** Browser `fetch()` does not distinguish a TLS certificate error from a downed host or CORS refusal cross-origin; `/fleet` surfaces these uniformly as "Can't reach" with actionable troubleshooting hints.
- **Cross-origin storage isolation:** Each origin (`https://host-a.ts.net:8443` vs `https://host-b.ts.net:8443`) has separate `localStorage` and IndexedDB. Use one preferred fleet origin and **Backup → Export/Import** to move registries between origins or devices.
- **TrueNAS local certificates:** TrueNAS SCALE ships with a self-signed certificate (`CN=localhost`). The NAS-local bridge solves browser TLS cleanly via its `tailscale/tailscale` Serve sidecar (automatic Tailscale HTTPS cert), while bridge-to-TrueNAS HTTPS pins the TrueNAS CA via `TRUENAS_CA_FILE` / `NODE_EXTRA_CA_CERTS` rather than disabling certificate verification.
- **Tailscale Serve Unix socket requirement:** Linux agents require a Tailscale version supporting `unix:` Serve targets (`1.104+` verified; `1.80.3` does not support `unix:`).
- **Apple native client (Stage 4):** Not yet built in this repository (Linux development environment); Xcode on macOS is required to compile, sign, and test SwiftUI binaries.
