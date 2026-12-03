# Homebase Apple Client (iOS, iPadOS & macOS)

Shared SwiftUI client for Homebase 2.0 connecting directly to Linux Homebase agents and TrueNAS SCALE bridges over Tailscale HTTPS.

## Highlights

- **Shared SwiftUI codebase:** `NavigationSplitView` on macOS and iPadOS; compact `TabView` + `NavigationStack` on iOS.
- **Zero third-party dependencies:** Pure Swift 5.10+, SwiftUI, Observation, Foundation `URLSession`, and Apple `Security` Keychain.
- **Offline-first & bounded ≤ 25 MB cache:** Launches immediately from app-private storage (`OfflineCacheStore`), persists sanitized snapshots (tokens stripped) and tiered metric rollups (`1m`/24h, `15m`/7d, `1h`/30d, `1d`/90d), prunes oldest history first under the budget, disables mutations offline (no offline command queue), and immediately purges cached host data on `403` revocation.
- **Independent per-host polling:** Each host runs its own cancellable polling task (5 s when viewed, 10 s fleet overview, paused in background). One unreachable host never blocks others.
- **Strict security:** Normal TLS verification (no bypass), pinned `hostId` identity check on every response, `X-Server-Token` + `X-Homebase-Host` binding on all `POST /api/v1/*` actions, secret-free `homebase.fleet.registry` v1 export/import, and device-local Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).

## Building & Testing on macOS

### One-command MacBook setup & verification

```sh
./apple/scripts/setup-xcode.sh
```

This runs `swift test`, `swift build`, and `xcodegen generate` (if installed).

### Manual commands

```sh
cd apple
swift test
swift build
brew install xcodegen && xcodegen generate && open Homebase.xcodeproj
```

Then configure your private signing team in Xcode (no App Store publication). See [docs/APPLE-SIGNING-AND-DEVICE-TESTING.md](../docs/APPLE-SIGNING-AND-DEVICE-TESTING.md) for personal signing, Ad Hoc distribution, and the physical-device verification checklist.
