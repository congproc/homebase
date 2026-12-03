# Homebase

A private dashboard and control panel for one Linux home server: CPU, memory, drives (health, temperature, throughput, filesystems) and network, Docker containers, tmux sessions, Claude Code / Codex / Ollama, systemd services, visitor traffic for your own sites, wall power and electricity cost from a Tapo smart plug, and a smart nightly sleep schedule with RTC wake. Pages for things a machine doesn't have (no Docker, no GPU, no plug…) hide themselves.

It runs as an unprivileged **user** service with a loopback TCP listener and an optional private Unix socket for Tailscale Serve. A release needs only Node.js and has no npm runtime dependencies.

## Install on a machine

Requirements: Linux with systemd, Node.js **22.13+**. Optional: Docker, tmux, Ollama, Tailscale, `nvidia-smi` for NVIDIA GPUs, `smartmontools` for drive health (missing tools simply show as unavailable). AMD and Intel GPUs need nothing extra.

One line (downloads the latest release, verifies its checksum, and fetches Node.js 24 into the install folder if the machine has no Node.js 22.13+):

```sh
curl -fsSL https://raw.githubusercontent.com/congproc/homebase/main/get.sh | bash
```

Run as your normal user (not root). Re-run the same line to upgrade. Pass options after `bash -s --`, e.g. `... | bash -s -- --tailscale --port 8790`; `--no-linger` skips start-at-boot. Read [`get.sh`](get.sh) first if you prefer.

With git (no npm needed — the built dashboard is committed):

```sh
git clone https://github.com/congproc/homebase.git
cd homebase
./install.sh --linger          # copy to ~/.local/share/homebase, start it, and start at boot
```

Upgrade later with the **Update** button that appears in the dashboard's top bar when a new release is out, or with `cd homebase && git pull && ./install.sh` (settings are kept).

Or from a release tarball (Releases page):

```sh
sha256sum -c homebase-1.7.0.tar.gz.sha256
tar xzf homebase-1.7.0.tar.gz && cd homebase-1.7.0
./install.sh --linger
```

No Node.js 22.13+? The quickest way is [nvm](https://github.com/nvm-sh/nvm): `nvm install 24`. If the service can't find it, run `HOMEBASE_NODE=$(which node) ./install.sh --linger`.

Homebase listens on `127.0.0.1` for local TCP access. From another computer use an SSH tunnel (`ssh -L 8787:127.0.0.1:8787 you@server`) or `--tailscale` below.

Open http://127.0.0.1:8787. Useful options (`./install.sh --help`):

| Option | Effect |
|---|---|
| `--port N` | listen on another loopback port |
| `--in-place` | run from the current directory instead of copying (used for a development checkout) |
| `--linger` | keep running while you are logged out / start at boot (`loginctl enable-linger`) |
| `--tailscale` | record this device's tailnet origin and login, and publish the private socket with `tailscale serve --https=8443` (tailnet-only, never Funnel) |
| `--with-power` | afterwards, install the root integration below (asks for your sudo password) |

Re-running `install.sh` upgrades in place and keeps your settings. Remove with `./uninstall.sh` (add `--purge` to delete settings and alert history).

**Small machines (2–8 GB RAM).** The installer starts Node with a 1 MB young generation and a heap ceiling of 128 MB (≤ 4 GB RAM) or 256 MB, so Homebase stays around 40–100 MB. With no dashboard open it only runs the alert check, the energy log and (if enabled) the power-profile controller — well under 1 % of one core. Missing tools (Docker, tmux, the NVIDIA driver) are never spawned.

### Upgrading to 2.0

Homebase 2.0 moves Tailscale Serve from `http://127.0.0.1:PORT` to a private Unix socket. The installer migrates existing Serve setups and reads the systemd unit's `Environment=` settings, including drop-ins. Settings from `EnvironmentFile=` or `environment.d` are outside automatic migration. Tailscale requires sudo once to set the socket target. Version 1.104 supports `unix:` targets, and 1.80.3 lacks support. Upgrade Tailscale if needed.

If the dashboard update cannot set the socket target, it stops before replacing release files or restarting Homebase. For git checkouts, it restores the previous checkout when it can do so safely. Otherwise the checkout files stay on the new version and the service stays running without a restart until you complete the one-time step. Look for the recovery command in the dashboard or in `~/.local/state/homebase/update.log`. Run the command in a terminal on the server so the installer can prompt for your sudo password.

If the update reports “Homebase cannot migrate Tailscale Serve”, follow the displayed action to verify Serve status or match the origin port to the Serve HTTPS port before retrying.

If the installer reports “Homebase: check Tailscale Serve”, the upgrade continues. The warning lists any current proxy targets and gives the command to point Serve at the private socket. Homebase 2.0 refuses remote requests over TCP.

If a tailnet request gets `403` because Serve still targets TCP, use the recovery command in the response. The command below uses port 8443 and the default runtime socket.

```sh
sudo tailscale serve --bg --https=8443 "unix:${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/homebase/serve.sock"
```

Use the HTTPS port from your configured Tailscale origin, or 443 if the origin omits the port. Use the path from `HOMEBASE_SERVE_SOCKET` or `tailscale.socket` if configured, or `$HOME/.local/state/homebase/serve.sock` if the runtime directory is unavailable.

To roll back, re-run the Homebase **1.17** installer with `--tailscale` to point Serve back to `http://127.0.0.1:PORT` using the configured port.

### Optional root integration (sleep schedule, system services, SMART, desktop on/off, power profiles, restart/power off, disk cleanups)

Nightly smart sleep, start/stop of system services, SMART drive health, turning the desktop on/off, power profiles, restart/power off and the APT/journal/snap cleanups need a one-time root setup (re-run it after updating to pick up new operations). Review `system/` first, then:

```sh
python3 system/install-power.py --check --user "$USER"   # validate only, changes nothing
sudo python3 system/install-power.py --user "$USER"
```

It installs a fixed-purpose root helper (`/usr/local/sbin/homebase-power`: strict JSON schema, no shell), the busy check and night controller scripts, the `server-night-sleep` timer/service, and a sudoers rule that lets **only that account** run the helper without a password. The helper's `profile eco|balanced|performance` operation only sets the power-profiles-daemon profile, the RAPL package limits and the NVIDIA power limit, computed from the hardware's own defaults (the untouched firmware limits are recorded in `/run` at the first change after boot). The `machine reboot|poweroff` operation reads the account's login password on stdin and checks it itself with PAM's `unix_chkpwd` before scheduling the shutdown, so the passwordless sudo rule alone cannot take the machine down. The `cleanup apt|snaps|journal <200M|500M|1G>` operation runs only `apt-get clean`, `journalctl --vacuum-size` or `snap remove --revision` for disabled revisions; it takes no path, so it can never delete an arbitrary file as root. The `smart <disk>` operation is read-only, accepts only whole-disk names, returns a fixed subset of `smartctl` output, and skips drives in standby so it never spins them up. Existing files are backed up to `/var/backups/homebase-power/<timestamp>/`, the sudoers file is validated with `visudo` before it goes live, and nothing suspends during installation. On a new machine nightly sleep starts **disabled** — turn it on in **Power → Sleep & desktop**. Remove with `sudo python3 system/install-power.py --uninstall`.

The night controller skips the night if the server is busy (CPU ≥ 15 %, network ≥ 1 MiB/s, busy containers, backups/transfers, NVIDIA compute jobs or an AMD/Intel GPU ≥ 30 % busy, sleep inhibitors, and optionally SSH sessions, non-shell tmux panes or selected services), arms an RTC alarm for the wake time, suspends, and restores everything on resume. If `sleep.target` was masked (an always-on server), it is masked again after resume. Details: `docs/SLEEP-HANDOFF.md`.

## Development

```sh
npm ci
npm run dev        # live-reload dashboard + server
npm test && npm run typecheck && npm run lint
npm run build      # rebuild dist/ — commit it, since git installs use it
npm run package    # release/homebase-<version>.tar.gz
```

## Configuration

Machine-specific settings live in `~/.config/homebase/config.json` (or `$HOMEBASE_CONFIG`), created from `config.example.json` on first install:

```jsonc
{
  "port": 8787,
  "displayName": "Home server",                  // defaults to the hostname, up to 64 characters
  "services": {                                   // labels and health probes; order = display order
    "user:finance.service": {"name": "Finance", "description": "Personal finance tracker", "port": 8000,
                             "remoteUrl": "https://{hostname}"},   // link shown when opened over the tailnet
    "user:shop.service": {"name": "Shop", "port": 8790, "probe": "tcp"} // tcp: don't log a probe as a visitor
  },
  "hiddenUnits": ["cloud-init"],                  // unit-name prefixes to leave out of Hosted services
  "updates": {"check": true},                     // look for new releases on GitHub (Host → Homebase)
  "tailscale": {"origin": "https://host.tailnet.ts.net:8443", "login": "you@example.com", "socket": null},
  "access": {"roles": {"viewer@example.com": "viewer", "operator@example.com": "operator"}},
  "traffic": {
    "logDir": "~/.local/state/homebase-sites",    // where your sites write <prefix>-YYYY-MM-DD.jsonl
    "controlFile": "~/.config/homebase/access-control.json",
    "sites": [{"id": "shop", "name": "Shop", "unit": "shop.service", "port": 8790, "prefix": "access"}]
  }
}
```

Optional sections (leave them out if they don't apply):

```jsonc
{
  "energy": {                                     // power monitoring: see Energy below
    "tapo": {"host": "192.168.1.50", "email": "you@example.com", "password": "your-tapo-password"},
    "tariff": "evn", "vat": 0.08, "householdKwh": 250
  },
  "features": {"docker": false, "gpu": true},      // force a dashboard feature off or on (normally detected)
  "storage": {"trashDays": 7}                     // days before items moved to the trash from Storage are deleted for good (0 = keep)
}
```

`tailscale.socket` defaults to `$XDG_RUNTIME_DIR/homebase/serve.sock` (using `/run/user/<uid>` when `XDG_RUNTIME_DIR` is unset), with `~/.local/state/homebase/serve.sock` as the fallback. A custom path must be absolute and at most 100 bytes.

- **`access.allowedOrigins`** defaults to `[]`. On each host the fleet page reads, list the exact HTTPS origin of the dashboard serving the fleet page, including any non-default port. Entries must omit wildcards, paths, and trailing slashes.
- **`discovery.enabled`** defaults to `true`. Controls whether `GET /api/v1/discovery` may list same-tailnet peers from local `tailscale status --json`.

After editing, restart with `systemctl --user restart homebase`. The `HOMEBASE_PORT`, `HOMEBASE_TAILSCALE_ORIGIN`, `HOMEBASE_TAILSCALE_LOGIN`, and `HOMEBASE_SERVE_SOCKET` environment variables override the file.

Traffic is opt-in: each site writes one JSON object per request (`t` ISO time, `ip`, `ua`, `m`, `p`, `s` status, `b` bytes, `src` `local|tailnet|funnel`, optional 12-hex `sid` session hash — never cookies or passwords) and re-reads the control file for sign-outs and IP blocks.

## Access and security model

- **Local access.** TCP binds to `127.0.0.1` and resolves each peer's Unix UID via `/proc/net/tcp*`. Only the non-root service account gets owner access. TCP rejects Tailscale identity headers.
- **Tailnet access** uses a private `0600` socket in a `0700` directory. Homebase checks the `X-Forwarded-Host` that Serve sets against the configured `*.ts.net` host and port. `tailscale.login` has the `owner` role. Add Tailscale logins to `access.roles` to grant `viewer` (read-only), `operator` (routine controls), or `owner` (including destructive actions). Unlisted logins are denied.
- **Fleet page reads.** `access.allowedOrigins` allows cross-origin GET requests and their preflights for `/api/v1/identity` and `/api/v1/summary` from exact HTTPS origins only. Tailnet login and role checks still apply.
- **Mutations** require a per-process token, a JSON body, and a matching `Origin` when present. The v1 API also requires the target `hostId` on POSTs. Commands are allowlisted and run with argument arrays. Docker, tmux, agent and service actions are bound to the current inventory.
- **Audit log.** Homebase records POST outcomes and access or role denials in `~/.local/state/homebase/audit.jsonl` (`0600`). It rotates at 1 MiB (1,048,576 bytes) and keeps one archive, `audit.jsonl.1`. Unauthenticated denials are rate-limited and summarized.
- **Deleting files** (Storage → Disk usage) runs as the dashboard account, never as root. Each delete is checked again on the server right before acting and refused for filesystem roots, your home folder, mountpoints (or folders with something mounted inside), Homebase's own files, protected categories (keys, databases, the OS, installed software), package-owned paths, paths through a symlink, files open in your programs, and anything that changed since you confirmed. Items go to the desktop trash by default; permanent deletes, emptying from the trash and anything over 1 GB / 1,000 files (counted over the whole batch when several are selected) need the account password (same lockout as restart/power off). In a batch each item is checked and reported on its own; any that can't be deleted are left alone.
- **Browser hardening:** strict `Content-Security-Policy` (`frame-ancestors 'none'`), `X-Frame-Options: DENY`, `no-referrer`, COOP/CORP same-origin.
- Do not expose Homebase through a public reverse proxy or Tailscale Funnel. Without Tailscale, use an SSH tunnel: `ssh -L 8787:127.0.0.1:8787 you@server`.

Legacy API compatibility in 2.0

- An unknown `action` on `POST /api/update` or `POST /api/storage` returns `403` with `Not allowed`. These actions previously returned `400`.
- `/api` with no trailing path returns a JSON `404` after transport access checks.
- Legacy POSTs require the `application/json` media type, with optional parameters. The 32 KiB body limit is counted in bytes.


## Fleet view

Open `https://<host>:8443/fleet` or select **Fleet** in the dashboard header. Each machine has a card with its online state, CPU use, memory use and root-disk use. Select a card to open that machine's dashboard.

There are three ways to add machines to `/fleet` (every method verifies HTTPS TLS, live `/api/v1/identity`, and authorization before saving):

- **One-tap connect from your phone (no SSH or restart):** select **Find on tailnet** (or type a short machine name like `nas` in **Add machine**). For any online machine that hasn't allowed this Fleet page yet, tap **Allow →** to open that host, tap **Allow & return**, and Homebase adds your Fleet origin live in memory and returns you with a verified pairing link ready to add.
- **QR pairing & CLI:** open **Pair / Access** in `/fleet` to show a scannable QR code and manage allowed origins in the browser, or run `homebase pair --fleet-origin https://machine-a.<tailnet>.ts.net:8443 --allow` (or `homebase allow https://machine-a.<tailnet>.ts.net:8443`) on the target host.
- **Manual address or pairing link:** select **Add machine**, enter a short machine name (`nas`), full MagicDNS address (`nas.<tailnet>.ts.net:8443`), or paste a `homebase pair` link.

Each browser origin stores its own registry and last-known readings (`homebase.fleet.self.v1` pins the page's own host ID). Use **Backup** to move a secret-free JSON registry between devices or browsers; imports validate every entry, handle endpoint moves, and refuse to overwrite an existing address whose pinned host ID differs.

### Offline PWA & bounded cache

Both `/` and `/fleet` register a versioned service worker (`/sw.js`) that precaches the app shell and lazy route chunks for offline cold launch while never caching `/api/*` responses. Sanitized snapshots and tiered metric rollups (1-min/24h, 15-min/7d, hourly/30d, daily/90d) are stored in IndexedDB under a configurable **≤ 25 MB** budget (including app assets) with oldest-first pruning, zero credentials/tokens/logs cached, automatic purge on `403` access revocation, and read-only offline mode (all controls disabled while offline). Manage cache size, retention, and clearing under **Host → Offline cache & PWA** or **Fleet → Backup → Cache**.

### TrueNAS SCALE bridge

TrueNAS SCALE hosts can join your Fleet independently without installing the Linux agent on TrueNAS OS or routing through Ubuntu. Deploy the zero-dependency NAS-local bridge container with its Tailscale Serve sidecar ([truenas/docker-compose.yml](truenas/docker-compose.yml)) — it speaks both TrueNAS JSON-RPC 2.0 WebSocket (`/api/current`) and REST v2.0 (`/api/v2.0`), keeps API keys on the NAS with strict TLS verification, and serves `/api/v1/*`, `/fleet`, and the dashboard directly. To install, run `./truenas/setup.sh` from the Homebase folder on the TrueNAS SCALE shell: it asks for your TrueNAS API key and Tailscale auth key (hidden input, saved as private files), starts the bridge, and prints a pairing link to paste into Fleet. See [docs/TRUENAS-BRIDGE.md](docs/TRUENAS-BRIDGE.md) for details and manual setup.

Open the fleet page from one preferred machine. Each other machine needs that page's exact HTTPS origin, including its port, in `access.allowedOrigins`. The machine serving the page reads its own data directly.

Rollout

1. On each machine you want to add to your Fleet page, run one command in its terminal (installs or upgrades Homebase, configures Tailscale Serve over the private socket, and allows your Fleet hub automatically — no second command or JSON editing):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/congproc/homebase/main/get.sh | bash -s -- --fleet https://machine-a.<tailnet>.ts.net:8443
   ```
   (Short names like `--fleet machine-a` also work, and running the installer interactively on a fresh Tailscale machine guides you through tailnet and Fleet access in the same terminal.)
2. Open `https://machine-a.<tailnet>.ts.net:8443/fleet` and tap **Find on tailnet** (or **Add machine** with a short name like `machine-b`).

## Features

Eight pages, grouped in the sidebar: **Monitor** — Overview, Resources, Storage, Traffic; **Workloads** — Services (hosted services · containers), AI & terminals (agents, Ollama models, tmux); **System** — Power (usage & cost · save power · sleep & desktop), Host. Keys `1`–`8` switch pages; old links such as `#/energy` or `#/containers` still open the right place.

- **Overview / Resources:** live CPU, memory, disk, network every 5 s with a 15-minute history (paused while no dashboard is open; gaps are shown as breaks), health summary, top processes.
- **Storage:** every physical drive (SATA, NVMe, USB, virtual) with model, serial, firmware and PCIe link, temperature from the drive's own sensors, live read/write throughput, IOPS and busy %, a 15-minute I/O chart, partitions with mount points and usage (including LVM/LUKS volumes), and SMART health — pass/fail, wear / life left, power-on time, bad and pending sectors, media errors, lifetime bytes written. Capacity, temperatures and I/O need no root; SMART needs `smartmontools` and the root integration (re-run `install-power.py` to add it). Failing drives and high temperatures also raise the overall health level.
- **Disk usage** (Storage): which folders and files take the space, as an interactive treemap per filesystem with a sortable list, coloured by cleanup category, age or growth since the previous scan. Scans run on request in a separate low-priority process (nice 19, idle I/O; about 10 s and 280 MB peak for 1.4 M files) and are cached, so browsing costs nothing until you rescan. Selecting an item shows what you need to decide: size on disk and what deleting would really free (hardlinks, copy-on-write), newest and oldest file inside, owner and permissions, which of your programs have it open, the apt package or git repository it belongs to, and the file types inside. **Cleanup** measures and runs each tool's own cleanup (APT cache, journal, disabled snaps, Docker build cache and images, pip, npm, trash, Ollama models), ranks what is worth reviewing, lists what grew since the last scan, and explains space the map can't see (unreadable folders, deleted files still held open). Select several items at once (Ctrl/Cmd-click, Shift-click for a range, Ctrl/Cmd+A; long-press or **Select** on touch). Ctrl/Cmd+C copies the selected paths. The list sorts by any column and works from the keyboard like a file manager (arrows, Shift+arrows, Enter to open, Backspace to go up, Delete). Deleting moves items to the desktop trash first, with restore. Low free space or a disk that will fill within two weeks adds a badge, a toast and a banner naming the biggest things to review; the forecast comes from hourly free-space samples.
- **Updates:** when a newer release is on GitHub, an **Update** button appears in the top bar and an **UPDATE** badge in the sidebar; **Host → Homebase** (or click the version in the sidebar) shows the installed version, release notes and *Check now*. Homebase checks at start and every 12 h — set `"updates": {"check": false}` to turn that off; then only *Check now* contacts GitHub. Updating keeps your settings, restarts Homebase and reloads the page:
  - **Installed copy** (one-liner or tarball): downloads the release, verifies its SHA-256 and runs its `install.sh`.
  - **Git checkout** (`--in-place`): `git pull --ff-only`, then `./install.sh --in-place`. Refused while tracked files have uncommitted changes, so local work is never overwritten.

  The installer runs in a separate systemd unit so the restart can't interrupt it; its log is `~/.local/state/homebase/update.log`, and if it fails the previous version keeps running. When the root-installed sleep scripts differ from the running version, the panel shows the `sudo` command that refreshes them.
- **GPU:** NVIDIA (via `nvidia-smi`), AMD (`amdgpu`) and Intel integrated or Arc (`i915` / `xe`) — utilization, VRAM, temperature, power, fan and clocks where the driver exposes them, a 15-minute chart per GPU, and the processes using it. AMD/Intel readings come straight from sysfs without root; Intel utilization is the share of time the GPU was out of its idle (RC6) state, and per-process use (DRM fdinfo) covers processes of the account running Homebase. Integrated GPUs share system memory, so no VRAM is shown for them.
- **Host:** machine details, sleep periods since boot, interfaces, and **Features on this machine**: which optional parts of the dashboard apply here and why. Containers, tmux, AI agents, Traffic, power monitoring and GPU appear only when detected — the tool is installed, the site or plug is configured, the hardware is present. Detection looks at installation, not momentary state, so a stopped Docker daemon doesn't make the page vanish. Override with `"features": {"<id>": true|false}` (`docker`, `tmux`, `ai`, `traffic`, `energy`, `gpu`).
- **Power → Usage & cost** (needs a TP-Link Tapo P110 / P110M / P115 plug the server is plugged into): live watts, energy today and this month, a 24-hour chart of 5-minute readings, and hourly, daily and monthly bars — all read from the plug's own meter over the LAN (KLAP protocol, no cloud), so they cover time the dashboard was closed and the server slept. Turn on **Third-Party Compatibility** in the Tapo app (Me → Third-Party Services) and use the Tapo account login. The email and password stay on the server; only the plug's address reaches the dashboard.
  - **Cost:** `"tariff": "evn"` uses the built-in EVN residential 5-tier tariff (from 1 Nov 2026, before VAT; `"vat"` defaults to 8 %). Because tiered prices depend on the whole meter, the server's kWh are priced on top of `"householdKwh"` (your usual monthly use, server included) — what the bill drops by if the server were off. Use your own tiers with `"tariff": {"tiers": [[100, 1901], [null, 2289]], "vat": 0.1, "currency": "VND"}`, or a flat `"pricePerKwh"` and `"currency"`.
  - **Estimate:** first as if the server ran 24/7 at its measured awake power; meanwhile a once-a-minute heartbeat logs when the machine is awake (`~/.local/state/homebase/energy-log.json`). After the first full day a provisional prediction from the real on-time and the plug's daily energy appears, and after 7 days it becomes the main figure.
- **Services → Containers:** start, stop, restart, last 80 log lines (stop/restart confirm first).
- **AI & terminals → Tmux sessions:** create (in their own systemd scope, so they survive Homebase restarts), preview, kill, copy attach command.
- **AI & terminals:** Claude Code, Codex and Google Antigravity (`agy` CLI, or the `antigravity` IDE binary) — sessions started in tmux, per-process stop — plus the Ollama service and its loaded models. Agents that aren't installed are folded away with install hints. **Usage limits** leads the page and tracks each agent's rolling 5-hour and weekly subscription quotas with reset countdowns, exact reset times, banked reset credits and their expiry dates (Claude Code, Codex, and Antigravity), burn-rate warnings, a 7-day trend chart, and sidebar/Overview alerts at 80 % and 95 %. All three services query their live usage endpoints using local OAuth logins read-only (never refreshed or stored), falling back to local Codex session logs (`~/.codex/sessions`) or cached readings when offline or expired. Configure or turn off API polling per service under `"aiLimits"` in `config.json`.
- **Services → Hosted services:** custom user units and system units with health checks, start/stop/restart, per-service "prevent sleep".
- **Traffic:** devices, sign-ins, security alerts (unread ones lead the page; handled ones move below the numbers) (failed or rate-limited sign-ins, new public devices — checked every 20 s even with no dashboard open), sign out / block IP, heatmap, Tailscale routes and devices.
- **Power → Save power → Power profile** (needs the root integration): **Eco**, **Balanced** or **Performance** — the power-profiles-daemon profile, the CPU package power limits (Intel RAPL) and the NVIDIA power limit, all derived from the machine's own firmware/driver defaults and never above them. **Auto** stays on Eco (or Balanced) and boosts to Performance the moment CPU (30-s average) or GPU use crosses a threshold or Ollama loads a model, then falls back after a few quiet minutes. A monthly report shows hours and plug-measured average watts per profile, and the kWh and money saved versus Performance. Default is *Off*: Homebase changes nothing until you pick a mode. Limits reset at reboot and are re-applied when Homebase starts.
- **Power → Save power → Advisor:** read-only checks with watts and cost per month — GPU idle draw with a display attached, the desktop, nightly sleep, CPU idle states hidden by the firmware, PCIe ASPM (including when the BIOS withholds it from Linux, with the BIOS settings to change).
- **Restart / Power off:** buttons in the host strip on Overview and Host. Each asks for the server account's login password, checked by the root helper and never stored; five wrong passwords in 10 minutes lock the buttons for 15 minutes. Needs the root integration.
- **Power → Sleep & desktop:** timeline, last nightly result, schedule and safeguards side by side, and a **Desktop (GUI)** switch: turn the graphical desktop off (boots to text mode, frees its memory and the GPU; SSH, Tailscale, services and tmux keep running) or back on. Needs the root integration.
- Keyboard: `Ctrl K` command palette, `1`–`9`/`0` the first ten visible pages, `R` refresh. Installable as an app (PWA manifest). The favicon and logo status light turn amber/red when the server needs attention.

## Development

```sh
npm ci
npm run dev          # Vite on http://127.0.0.1:5173 + the agent on 8787
npm test             # node + python test suites (including E2E validation)
npm run typecheck && npm run lint
npm run build        # dist/
npm run package      # release/homebase-<version>.tar.gz + .sha256
npm run verify:release
```

Further documentation: [Threat model](docs/THREAT-MODEL.md) · [OpenAPI 3.1 contract](docs/api/README.md) · [TrueNAS SCALE bridge](docs/TRUENAS-BRIDGE.md) · [Migration & rollback](docs/MIGRATION-AND-ROLLBACK.md) · [Private signing & device testing](docs/APPLE-SIGNING-AND-DEVICE-TESTING.md).

Layout: `server/` (dependency-free Node agent), `app/` + `src/` + `components/ui/` (React 19 + Vite + Tailwind 4 frontend), `system/` (root integration), `brand/` (logo masters and icon exports), `tests/`.

## Brand

The mark is a lowercase **h** whose counter is a lit doorway; the dot is the wordmark's period and the live status light. In the dashboard the dot follows system health (ink when normal, amber when something needs attention, red and pulsing when critical or disconnected), and so does the browser-tab favicon. Masters and exports live in `brand/`. Colours: lime `#d1ee97`, ink `#101113`. Keep clear space of one stem width around the mark; don't use the regular cut below 24 px (use `homebase-symbol-small.svg`).

## License

[MIT](LICENSE) © 2026 congproc. `vendor/` keeps its own upstream license.
