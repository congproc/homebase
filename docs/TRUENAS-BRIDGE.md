# Homebase TrueNAS SCALE Bridge

The TrueNAS SCALE bridge lets your TrueNAS SCALE box join your Homebase fleet **independently** — without installing the Linux agent on the TrueNAS OS and without depending on Ubuntu as a proxy.

It runs as a lightweight, zero-dependency Node 22 container (Docker Compose / TrueNAS Custom App) paired with a `tailscale/tailscale` sidecar that serves HTTPS over a private Unix socket (`/run/homebase/serve.sock`).

## Architecture & Security Highlights

- **Independent availability:** Serves `/api/v1/*`, `/fleet`, and the Homebase dashboard directly from the NAS. If Ubuntu is offline, TrueNAS stays live on `/fleet` and its own dashboard remains accessible.
- **Versioned TrueNAS APIs:** Automatically prefers TrueNAS JSON-RPC 2.0 WebSocket (`/api/current`, TrueNAS 25.04+ / 24.10+) and falls back to TrueNAS REST v2.0 (`/api/v2.0`, TrueNAS 24.x) when `/api/current` is unavailable.
- **Strict TLS verification:** Never disables certificate verification. Uses standard HTTPS verification or a pinned TrueNAS local CA certificate (`TRUENAS_CA_FILE` + `NODE_EXTRA_CA_CERTS`). Rejects non-loopback `http://` URLs.
- **Credentials stay on the NAS:** The TrueNAS API key is read from a `0600` secret file (`/run/secrets/truenas_api_key`) inside the NAS-local container and is never sent to browsers, logs, audit entries, or offline caches.
- **Read-only by default:** Only an explicit allowlist of read methods is permitted (`system.info`, `pool.query`, `disk.query`, `alert.list`, `service.query`, `app.query`/`chart.release.query`, `interface.query`, `reporting.*`). Optional operator-role service/app controls (`service.start/stop/restart`, `app.start/stop`) require `TRUENAS_ALLOW_CONTROLS=true`. Destructive pool, dataset, user, and power APIs are never exposed.
- **Same 2.0 trust boundary:** Private Serve Unix socket (`0700` dir, `0600` socket), verified `Tailscale-User-Login` roles (`viewer`/`operator`/`owner`), exact `access.allowedOrigins` CORS on `/api/v1/identity` and `/api/v1/summary`, persistent UUID v4 identity, `X-Homebase-Host` mutation binding, and audit logging.

## Setup on TrueNAS SCALE

### Quick setup (recommended)

You need two keys ready to paste:

- **TrueNAS API key:** in the TrueNAS web UI open the account menu (top right) → **API Keys** → **Add**, name it `homebase-bridge` (use a scoped read-only user/role if your version supports it).
- **Tailscale auth key:** generate one at <https://login.tailscale.com/admin/settings/keys>.

Then, from the Homebase release folder (or a repository checkout with `npm run build` done) on the TrueNAS SCALE shell, as root or a user in the `docker` group, run:

```sh
./truenas/setup.sh
```

The script:

1. Checks that Docker and Docker Compose are available.
2. Asks for the TrueNAS API key with hidden input and saves it to `truenas/secrets/truenas_api_key` (`0600`). The key is never echoed, logged, or passed on a command line.
3. Asks for the Tailscale auth key with hidden input and saves it to `truenas/secrets/ts_authkey` (`0600`). It saves the TrueNAS web UI address, your Tailscale login, the display name, and the optional Fleet address to `truenas/.env` (`0600`).
4. Optionally copies a TrueNAS CA certificate to `truenas/secrets/truenas_ca.crt` and mounts it (via the generated `truenas/secrets/compose.ca.yml`).
5. Starts the Tailscale sidecar, detects the bridge address (`https://homebase-truenas.<your-tailnet>.ts.net:8443`), builds and starts the bridge, and waits up to about 60 seconds for it to become healthy.
6. Prints the pairing QR code and link. Open Fleet on your phone, tap **Add**, and paste the link.

Re-running is safe: saved keys and settings are kept and offered as defaults. Setup migrates a Tailscale auth key from an older `truenas/.env` to the key file. Use `--reset-key` to replace the TrueNAS API key or `--reset-tailscale-key` to replace the Tailscale auth key.

For unattended installs, use `--non-interactive` and pass key **files** (never the keys themselves):

```sh
HOMEBASE_TRUENAS_API_KEY_FILE=/root/truenas_api_key \
HOMEBASE_TS_AUTHKEY_FILE=/root/ts_authkey \
TRUENAS_URL=https://truenas.local \
HOMEBASE_TAILSCALE_LOGIN=you@example.com \
./truenas/setup.sh --non-interactive
```

Run `./truenas/setup.sh --help` for all options and environment variables (`HOMEBASE_DISPLAY_NAME`, `HOMEBASE_ALLOWED_ORIGINS`, `HOMEBASE_TAILSCALE_ORIGIN`, `HOMEBASE_TRUENAS_CA_FILE`, `TRUENAS_ALLOW_CONTROLS`). If setup stops, it prints what failed and where to look (`docker logs homebase-truenas`, `docker logs homebase-truenas-tailscale`).

## Advanced: manual setup

Use these steps if you prefer to configure the bridge by hand or deploy it as a TrueNAS Custom App.

### 1. Create the TrueNAS API key and Tailscale auth key

In the TrueNAS SCALE web UI:
1. Open **Credentials → Users** (or your top-right account menu → **API Keys**).
2. Create a dedicated read-only user/role if your TrueNAS version supports scoped API keys (24.10+ / 25.04+), or create an API key named `homebase-bridge`.
3. Save the key into `truenas/secrets/truenas_api_key` with `chmod 600` (single line, no extra spaces).

Generate a Tailscale auth key in the Tailscale admin console and save it into `truenas/secrets/ts_authkey` with `chmod 600` (single line, no extra spaces). If upgrading from an older deployment, move the key from `truenas/.env` and delete the `TS_AUTHKEY` line. The sidecar reads the key from a read-only mount of the file.

### 2. Pin the TrueNAS certificate (if using a local/self-signed CA)

If your TrueNAS web UI uses a local TrueNAS CA certificate:
1. Export the CA certificate PEM from **Credentials → Certificates** and save it to `truenas/secrets/truenas_ca.crt`.
2. Uncomment the `truenas_ca.crt` mount in [docker-compose.yml](../truenas/docker-compose.yml) and set `TRUENAS_CA_FILE=/run/secrets/truenas_ca.crt`.
3. Use a hostname in `TRUENAS_URL` that matches the certificate SAN (e.g. `https://truenas.local`).

*(Do not disable TLS validation. If you prefer loopback HTTP inside a single host network, `http://127.0.0.1` is accepted only for loopback hosts.)*

### 3. Build and deploy with Docker Compose / TrueNAS Custom App

From the repository root, build the web frontend first (so `dist/` is included in the image):

```sh
npm run build
```

Configure environment variables (e.g. in `truenas/.env` or TrueNAS Custom App environment settings):

```env
HOMEBASE_DISPLAY_NAME=truenas-scale
HOMEBASE_TAILSCALE_ORIGIN=https://homebase-truenas.<your-tailnet>.ts.net:8443
HOMEBASE_TAILSCALE_LOGIN=you@example.com
HOMEBASE_ALLOWED_ORIGINS=https://cong-home.<your-tailnet>.ts.net:8443
TRUENAS_URL=https://truenas.local
TRUENAS_CA_FILE=/run/secrets/truenas_ca.crt
TRUENAS_TRANSPORT=auto
TRUENAS_ALLOW_CONTROLS=false
```

Start the stack:

```sh
docker compose -f truenas/docker-compose.yml up -d --build
```

After replacing either key or the pinned CA, add `--force-recreate` to the command so the containers pick up the updated mounts.

The `tailscale` sidecar reads [serve-config.json](../truenas/serve-config.json), provisions a real Tailscale TLS certificate for `homebase-truenas.<your-tailnet>.ts.net`, and proxies HTTPS port `8443` to `unix:/run/homebase/serve.sock`.

### 4. Pair and add to `/fleet`

Print the secret-free pairing QR code and link:

```sh
docker exec homebase-truenas node server/truenas-bridge.mjs --pair
```

Or open your existing `/fleet` page (e.g. `https://cong-home.<your-tailnet>.ts.net:8443/fleet`), click **Add machine**, and enter `homebase-truenas` (or the full address `homebase-truenas.<your-tailnet>.ts.net:8443`).

### 5. Verify independent operation

1. Confirm the TrueNAS card shows live CPU, ZFS ARC-aware memory %, and aggregated ZFS data pool storage % on `/fleet`.
2. Stop Homebase on Ubuntu (or shut Ubuntu down) and open `https://homebase-truenas.<your-tailnet>.ts.net:8443/fleet` directly — the TrueNAS card and full TrueNAS dashboard remain live while Ubuntu displays as unreachable/stale.

## Optional Controls

To allow `operator`-role users to start/stop/restart TrueNAS services (`cifs`, `nfs`, `ssh`, `smartd`, etc.) and start/stop TrueNAS Apps from the dashboard, set:

```env
TRUENAS_ALLOW_CONTROLS=true
```

All control actions require `X-Server-Token`, `X-Homebase-Host`, and at least the `operator` role, and are recorded in `/data/audit.jsonl`.
