# Homebase 2.0 — Migration & Rollback Guide

This guide covers upgrading Linux agents from `1.17.x` to `2.x`, upgrading/rolling back between `2.x` releases, and upgrading/rolling back the TrueNAS SCALE bridge without losing your persistent host identity or configuration.

---

## 1. Upgrading Linux Agents (`1.17.x` → `2.x`)

Homebase `2.0+` replaces loopback TCP proxying for Tailscale Serve with a private Unix socket (`$XDG_RUNTIME_DIR/homebase/serve.sock`, directory `0700`, socket `0600`).

### Standard upgrade (one-liner or tarball)

```sh
curl -fsSL https://raw.githubusercontent.com/congproc/homebase/main/get.sh | bash
```

Or from a local checkout:

```sh
./install.sh --in-place
```

What the installer does automatically:
1. Preserves `~/.config/homebase/config.json` and `~/.local/state/homebase/identity.json` (your host UUID does **not** change).
2. Migrates any legacy `HOMEBASE_TAILSCALE_*` drop-ins into `config.json`.
3. Detects if Tailscale Serve still targets `http://127.0.0.1:8787` and switches it to `unix:<socket>` (prompting once for `sudo` if required; if non-interactive and sudo is required, it aborts safely **before** modifying your installed files or restarting the service and prints the exact recovery command).
4. Rewrites and restarts `homebase.service`.

### Prerequisites for Tailscale Serve Unix sockets
- Tailscale must support `unix:` Serve targets (Tailscale `1.104+` verified; `1.80.3` lacks support).
- If the upgrade prints the one-time sudo recovery command, run it from a terminal on that machine:
  ```sh
  sudo tailscale serve --bg --https=8443 unix:/run/user/$(id -u)/homebase/serve.sock
  ```

---

## 2. Rolling Back Linux Agents

### Rolling back `2.y` → `2.x` (within 2.x)

1. Download the desired `2.x` release tarball and verify its checksum:
   ```sh
   sha256sum -c homebase-2.x.y.tar.gz.sha256
   tar -xzf homebase-2.x.y.tar.gz
   cd homebase-2.x.y
   ./install.sh
   ```
2. Your `config.json`, `identity.json`, `audit.jsonl`, and Tailscale Serve Unix socket stay intact — no re-pairing required.

### Rolling back `2.x` → `1.17.0`

Because `1.17.0` listens on loopback TCP (`127.0.0.1:8787`) rather than a private Unix socket:
1. Extract the `1.17.0` tarball (or check out tag `v1.17.0`).
2. Re-run the `1.17.0` installer with `--tailscale`:
   ```sh
   ./install.sh --tailscale
   ```
   This repoints Tailscale Serve back to `http://127.0.0.1:8787` and restarts `homebase.service`.
3. `~/.local/state/homebase/identity.json` is left untouched on disk, so upgrading back to `2.x` later restores the same host UUID.

### Clean uninstall

```sh
./uninstall.sh
```

`uninstall.sh` stops/disables `homebase.service` and removes installed binaries while leaving `~/.config/homebase/` intact unless you explicitly remove it.

---

## 3. Upgrading & Rolling Back the TrueNAS SCALE Bridge

Your TrueNAS bridge's persistent UUID (`identity.json`), `config.json`, and `audit.jsonl` live in the `bridge_data` Docker volume (`/data`).

### Upgrade

```sh
git pull --ff-only
npm run build
docker compose -f truenas/docker-compose.yml up -d --build
```

### Rollback

```sh
git checkout v2.x.y
npm run build
docker compose -f truenas/docker-compose.yml up -d --build
```

Because `bridge_data` (`/data`) and `tailscale_state` (`/var/lib/tailscale`) are named volumes, neither upgrades nor rollbacks change the TrueNAS `hostId` or require re-authenticating Tailscale.

---

## 4. Verifying Post-Upgrade / Post-Rollback Health

Run on the upgraded host (or from your phone on `/fleet`):
1. `curl -fsS http://127.0.0.1:8787/api/v1/identity` — confirm `hostId` matches the previously pinned UUID and `warnings` is empty.
2. Open `https://<host>.<tailnet>.ts.net:8443/fleet` — confirm no "Identity changed" warning appears and live metrics update.
3. Check `systemctl --user status homebase.service` and `~/.local/state/homebase/audit.jsonl` (mode `0600`).
