#!/usr/bin/env bash
# Install Homebase as a systemd user service on Linux (Node.js 22.13+).
# Options: --in-place | --prefix DIR | --port N | --no-start | --linger | --tailscale | --with-power
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${HOMEBASE_PREFIX:-$HOME/.local/share/homebase}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/homebase"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
IN_PLACE=0 START=1 LINGER=0 TAILSCALE=0 POWER=0 PORT=""
die() { echo "error: $*" >&2; exit 1; }
say() { printf '\033[1;32m›\033[0m %s\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift ;; --in-place) IN_PLACE=1 ;; --port) PORT="$2"; shift ;;
    --no-start) START=0 ;; --linger) LINGER=1 ;; --tailscale) TAILSCALE=1 ;; --with-power) POWER=1 ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;; *) die "unknown option $1 (see --help)" ;;
  esac; shift
done

[ "$(uname -s)" = Linux ] || die "Homebase needs Linux (it reads /proc and uses systemd)."
[ "$(id -u)" -ne 0 ] || die "run as your normal user, not root; the root parts are installed separately with --with-power."
command -v systemctl >/dev/null || die "systemd is required."
systemctl --user show-environment >/dev/null 2>&1 || die "no systemd user session (log in normally, or run: loginctl enable-linger $USER)."
[ -z "$PORT" ] || { [[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ]; } || die "invalid port $PORT"

NODE="${HOMEBASE_NODE:-$(command -v node || true)}"
[ -n "$NODE" ] || die "Node.js 22.13+ is required (set HOMEBASE_NODE=/path/to/node if it is not on PATH)."
NODE="$(readlink -f "$NODE")"
"$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || die "Node.js 22.13+ is required (found $("$NODE" --version))."

APP="$SRC"
if [ "$IN_PLACE" -eq 0 ]; then
  APP="$PREFIX"; [ "$APP" != "$SRC" ] || die "--prefix is the source directory; use --in-place instead."
fi
[ -f "$SRC/dist/index.html" ] || [ -d "$SRC/node_modules" ] \
  || die "dist/ is missing. Use a release tarball, or run: npm ci && npm run build"

CONFIG="$CONFIG_DIR/config.json"
READ_CONFIG="$CONFIG"
[ -f "$READ_CONFIG" ] || READ_CONFIG="$SRC/config.example.json"
UNIT_ENV="$(systemctl --user show homebase.service -p Environment --value)" || UNIT_ENV=""
{
  IFS=' ' read -r LEGACY_PORT REMOTE &&
  IFS= read -r -d '' CONFIG_SOCK
} < <(printf '%s' "$UNIT_ENV" | "$NODE" -e '
  const fs = require("node:fs");
  const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  // systemctl may quote an entire assignment or just its value.
  const words = fs.readFileSync(0, "utf8").match(/(?:[^\s"\x27\\]|\\[\s\S]|"(?:[^"\\]|\\[\s\S])*"|\x27(?:[^\x27\\]|\\[\s\S])*\x27)+/g) ?? [];
  const env = new Map(words.map(word => word.replace(/\\([\s\S])|["\x27]/g, (_, escaped) => escaped ?? "").split(/=(.*)/s, 2)));
  const remote = Boolean(config.tailscale?.origin || env.get("HOMEBASE_TAILSCALE_ORIGIN"));
  const port = Number(env.get("HOMEBASE_PORT") || config.port) || 8787;
  const socket = config.tailscale?.socket;
  const valid = typeof socket === "string" && require("node:path").isAbsolute(socket) && !socket.includes("\0") && Buffer.byteLength(socket) <= 100;
  process.stdout.write(port + " " + Number(remote) + "\n" + (valid ? socket : "") + "\0");
' "$READ_CONFIG") || die "could not read $READ_CONFIG"

RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
SOCK="$RUNTIME_DIR/homebase/serve.sock"
[ -d "$RUNTIME_DIR" ] || SOCK="$HOME/.local/state/homebase/serve.sock"
SOCK="${CONFIG_SOCK:-$SOCK}"
LEGACY_TARGET="http://127.0.0.1:$LEGACY_PORT"

restore_previous_checkout() {
  local head previous reflog_previous action changes
  # The 1.17 updater runs the installer with stdout redirected to this log.
  [[ /proc/$$/fd/1 -ef "$HOME/.local/state/homebase/update.log" ]] &&
    head="$(git -C "$SRC" rev-parse --verify HEAD)" &&
    previous="$(git -C "$SRC" rev-parse --verify --quiet 'ORIG_HEAD^{commit}')" &&
    [ "$previous" != "$head" ] &&
    git -C "$SRC" merge-base --is-ancestor "$previous" "$head" &&
    # ORIG_HEAD can outlive a pull. Check that it was the tip at the last fast-forward.
    reflog_previous="$(git -C "$SRC" rev-parse --verify --quiet 'HEAD@{1}')" &&
    [ "$previous" = "$reflog_previous" ] &&
    action="$(git -C "$SRC" reflog -1 --format=%gs HEAD)" &&
    [[ "$action" == *": Fast-forward" ]] &&
    changes="$(git --no-optional-locks -C "$SRC" status --porcelain --untracked-files=no)" &&
    [ -z "$changes" ] &&
    git -C "$SRC" reset --keep ORIG_HEAD
}

point_serve_at_socket() {
  local plain passwordless prompted="" tty=0 git_checkout=0 git_prefix
  local -a serve=(tailscale serve --bg --https=8443 "unix:$SOCK")
  if plain=$("${serve[@]}" 2>&1 1>&3); then
    if [ -n "$plain" ]; then printf '%s\n' "$plain" >&2; fi
    return 0
  fi
  if passwordless=$(sudo -n "${serve[@]}" 2>&1 1>&3); then
    printf '%s\n' "$plain" "$passwordless" >&2
    return 0
  fi
  if [ -t 0 ] && [ -t 1 ]; then
    tty=1
    printf '%s\n' 'Tailscale requires sudo to point Serve at the private Homebase socket.' >&2
    if prompted=$(sudo "${serve[@]}" 2>&1 1>&3); then
      printf '%s\n' "$plain" "$passwordless" "$prompted" >&2
      return 0
    fi
  fi

  if [ "$IN_PLACE" -eq 1 ] && git_prefix="$(git -C "$SRC" rev-parse --show-prefix 2>/dev/null)" && [ -z "$git_prefix" ]; then
    git_checkout=1
    if [ "$tty" -eq 0 ] && restore_previous_checkout; then
      printf '%s\n' 'Restored the previous checkout. The service was not restarted.' >&2
    else
      printf '%s\n' 'The files on disk are already the new version. The service was not restarted.' >&2
    fi
  fi
  {
    printf '\n%s\n' '--- Homebase 2.0 needs a one-time sudo step ---'
    if [ "$git_checkout" -eq 1 ]; then
      printf 'Open a terminal on the server and run cd %q && git pull --ff-only && ./install.sh --in-place --tailscale\n' "$SRC"
    else
      printf 'Re-run the downloaded installer from a terminal on the server (bash ./install.sh --prefix %q' "$APP"
      if [ "$TAILSCALE" -eq 1 ]; then printf ' --tailscale'; fi
      printf ').\n'
    fi
    printf '%s\n' 'The installer will ask for your sudo password.' \
      'Homebase 2.0 serves remote access from a private socket. Tailscale requires root for socket targets.'
    printf '%s\n' "$plain" "$passwordless" "$prompted"
    if ! grep -Eiq '401|403|permission|operator|access denied|serve config denied|not permitted|not authorized|must be root|requires root' <<< "$plain"; then
      printf '%s\n' 'tailscale version'
      tailscale version || true
      printf '%s\n' 'Upgrade Tailscale if needed. Unix targets require a newer Tailscale (1.104 verified, 1.80.3 lacks support).'
    fi
    printf '%s\n\n' '--- end ---'
  } >&2
  exit 1
}

if [ "$TAILSCALE" -eq 1 ]; then
  command -v tailscale >/dev/null || die "--tailscale: tailscale is not installed."
  read -r TS_HOST TS_LOGIN < <(tailscale status --json | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s),u=j.User?.[j.Self.UserID];console.log(j.Self.DNSName.replace(/\.$/,""),u?.LoginName||"")})') \
    || die "--tailscale: could not read tailscale status (is it logged in?)."
  [ -n "$TS_LOGIN" ] || die "--tailscale: this device has no user login (tagged devices are not supported)."
fi
if { [ "$REMOTE" -eq 1 ] || [ "$TAILSCALE" -eq 1 ]; } && command -v tailscale >/dev/null; then
  SERVE_TARGET=""
  if SERVE_STATUS="$(tailscale serve status --json)"; then
    SERVE_TARGET="$(printf '%s' "$SERVE_STATUS" | "$NODE" -e '
      const status = JSON.parse(require("node:fs").readFileSync(0, "utf8") || "{}");
      const [socket, legacy] = process.argv.slice(1);
      const targets = Object.values(status?.Web ?? {}).flatMap(web => Object.values(web?.Handlers ?? {})).map(handler => handler?.Proxy);
      if (targets.includes(socket)) console.log("socket");
      else if (targets.includes(legacy) || targets.includes(legacy + "/")) console.log("legacy");
    ' "unix:$SOCK" "$LEGACY_TARGET")" || SERVE_TARGET=""
  fi
  if [ "$SERVE_TARGET" = legacy ] || { [ "$TAILSCALE" -eq 1 ] && [ "$SERVE_TARGET" != socket ]; }; then
    point_serve_at_socket 3>&1
    trap 'if [ "$?" -ne 0 ]; then
      printf "To restore the previous TCP Serve target, run %s\n" "tailscale serve --bg --https=8443 $LEGACY_TARGET" >&2
    fi' EXIT
  fi
fi

if [ ! -f "$SRC/dist/index.html" ]; then
  say "Building the dashboard"
  (cd "$SRC" && "$NODE" node_modules/vite/bin/vite.js build >/dev/null)
fi
if [ "$IN_PLACE" -eq 0 ]; then
  say "Installing to $APP"
  mkdir -p "$APP"; rm -rf "$APP/server" "$APP/dist" "$APP/system"
  cp -R "$SRC/server" "$SRC/dist" "$SRC/system" "$APP/"
  for f in install.sh uninstall.sh config.example.json package.json README.md LICENSE; do [ -f "$SRC/$f" ] && cp "$SRC/$f" "$APP/"; done
  chmod 755 "$APP/install.sh" "$APP/uninstall.sh" "$APP/system/install-power.py"
fi

mkdir -p "$CONFIG_DIR" && chmod 700 "$CONFIG_DIR"
[ -f "$CONFIG" ] || { say "Creating $CONFIG"; install -m 600 "$SRC/config.example.json" "$CONFIG"; }
config_set() {
  "$NODE" -e 'const fs=require("fs"),[f,k,v]=process.argv.slice(1),c=JSON.parse(fs.readFileSync(f,"utf8"));let o=c,ks=k.split(".");for(const p of ks.slice(0,-1))o=o[p]??={};o[ks.at(-1)]=JSON.parse(v);fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n",{mode:0o600});' "$CONFIG" "$1" "$2"
}
[ -z "$PORT" ] || config_set port "$PORT"
PORT="${PORT:-$LEGACY_PORT}"

if [ "$TAILSCALE" -eq 1 ]; then
  config_set tailscale "$("$NODE" -e 'const [host,login,socket]=process.argv.slice(1);console.log(JSON.stringify({origin:`https://${host}:8443`,login,socket}));' "$TS_HOST" "$TS_LOGIN" "$SOCK")"
  say "Tailnet access: https://$TS_HOST:8443 (owner: $TS_LOGIN)"
elif [ "$REMOTE" -eq 1 ] && [ -z "$CONFIG_SOCK" ]; then
  config_set tailscale.socket "$("$NODE" -p 'JSON.stringify(process.argv[1])' "$SOCK")"
fi

say "Writing user service $UNIT_DIR/homebase.service"
MEM_KB=$(awk '/^MemTotal:/{print $2}' /proc/meminfo 2>/dev/null)
HEAP_MB=$([ "${MEM_KB:-0}" -gt 0 ] && [ "$MEM_KB" -le 4400000 ] && echo 128 || echo 256)
mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/homebase.service" <<UNIT
[Unit]
Description=Homebase server dashboard
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP
ExecStart=$NODE --max-semi-space-size=1 --max-old-space-size=$HEAP_MB $APP/server/index.mjs
Environment=PATH=$(dirname "$NODE"):$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=HOMEBASE_CONFIG=$CONFIG
UMask=0077
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable homebase.service >/dev/null

if [ "$START" -eq 1 ]; then
  systemctl --user restart homebase.service
  for _ in $(seq 1 20); do
    "$NODE" -e 'fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "http://127.0.0.1:$PORT/" 2>/dev/null && { OK=1; break; }
    sleep 0.5
  done
  [ "${OK:-0}" -eq 1 ] || die "Homebase did not start; see: journalctl --user -u homebase -n 50"
  trap - EXIT
  say "Homebase is running: http://127.0.0.1:$PORT"
fi

if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo no)" != yes ]; then
  if [ "$LINGER" -eq 1 ]; then
    loginctl enable-linger "$USER" && say "Homebase will now start at boot, even before you log in." || echo "  Could not enable start-at-boot as $USER. Run once: sudo loginctl enable-linger $USER"
  else echo "  Note: Homebase runs only while you are logged in. To start it at boot: loginctl enable-linger $USER"; fi
fi

POWER_CMD="sudo python3 $APP/system/install-power.py --user $USER"
if [ "$POWER" -eq 1 ]; then say "Installing the root integration (sleep scheduling, system services)"; $POWER_CMD
else printf '  Optional: sleep scheduling and system-service control need a one-time root setup:\n    %s\n' "$POWER_CMD"; fi
echo "  Settings: $CONFIG   Logs: journalctl --user -u homebase"
