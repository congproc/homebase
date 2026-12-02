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

if [ ! -f "$SRC/dist/index.html" ]; then
  [ -d "$SRC/node_modules" ] || die "dist/ is missing. Use a release tarball, or run: npm ci && npm run build"
  say "Building the dashboard"
  (cd "$SRC" && "$NODE" node_modules/vite/bin/vite.js build >/dev/null)
fi

if [ "$IN_PLACE" -eq 1 ]; then APP="$SRC"
else
  APP="$PREFIX"; [ "$APP" != "$SRC" ] || die "--prefix is the source directory; use --in-place instead."
  say "Installing to $APP"
  mkdir -p "$APP"; rm -rf "$APP/server" "$APP/dist" "$APP/system"
  cp -R "$SRC/server" "$SRC/dist" "$SRC/system" "$APP/"
  for f in install.sh uninstall.sh config.example.json package.json README.md LICENSE; do [ -f "$SRC/$f" ] && cp "$SRC/$f" "$APP/"; done
  chmod 755 "$APP/install.sh" "$APP/uninstall.sh" "$APP/system/install-power.py"
fi

mkdir -p "$CONFIG_DIR" && chmod 700 "$CONFIG_DIR"
CONFIG="$CONFIG_DIR/config.json"
[ -f "$CONFIG" ] || { say "Creating $CONFIG"; install -m 600 "$SRC/config.example.json" "$CONFIG"; }
config_set() {
  "$NODE" -e 'const fs=require("fs"),[f,k,v]=process.argv.slice(1),c=JSON.parse(fs.readFileSync(f,"utf8"));let o=c,ks=k.split(".");for(const p of ks.slice(0,-1))o=o[p]??={};o[ks.at(-1)]=JSON.parse(v);fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n",{mode:0o600});' "$CONFIG" "$1" "$2"
}
[ -z "$PORT" ] || config_set port "$PORT"
PORT="$("$NODE" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).port||8787)' "$CONFIG")"

RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
SOCK="$RUNTIME_DIR/homebase/serve.sock"
[ -d "$RUNTIME_DIR" ] || SOCK="$HOME/.local/state/homebase/serve.sock"
point_serve_at_socket() {
  local stderr version
  if stderr=$(tailscale serve --bg --https=8443 "unix:$SOCK" 2>&1 >/dev/null); then return; fi
  {
    printf '\n--- Homebase Tailscale Serve recovery ---\n'
    if [ -n "$stderr" ]; then printf '%s\n' "$stderr"; fi
    if grep -Eiq 'permission|operator|access denied|serve config denied|not permitted|not authorized|must be root|requires root' <<< "$stderr"; then
      printf 'On the server run once:\n  sudo tailscale serve --bg --https=8443 %q\n' "unix:$SOCK"
      printf 'Or grant your account operator access once, then re-run this installer with --tailscale:\n  sudo tailscale set --operator=%q\n' "$USER"
    else
      version=$(tailscale version 2>&1) || true
      printf 'Your Tailscale (%s) cannot serve unix: targets; upgrade Tailscale, then re-run this installer with --tailscale\n' "${version//$'\n'/ }"
    fi
    printf '%s\n\n' '--- End Homebase Tailscale Serve recovery ---'
  } >&2
}

if [ "$TAILSCALE" -eq 1 ]; then
  command -v tailscale >/dev/null || die "--tailscale: tailscale is not installed."
  read -r TS_HOST TS_LOGIN < <(tailscale status --json | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s),u=j.User?.[j.Self.UserID];console.log(j.Self.DNSName.replace(/\.$/,""),u?.LoginName||"")})') \
    || die "--tailscale: could not read tailscale status (is it logged in?)."
  [ -n "$TS_LOGIN" ] || die "--tailscale: this device has no user login (tagged devices are not supported)."
  config_set tailscale "$("$NODE" -e 'const [host,login,socket]=process.argv.slice(1);console.log(JSON.stringify({origin:`https://${host}:8443`,login,socket}));' "$TS_HOST" "$TS_LOGIN" "$SOCK")"
  say "Tailnet access: https://$TS_HOST:8443 (owner: $TS_LOGIN)"
  point_serve_at_socket
elif IFS= read -r -d '' CONFIG_SOCK < <("$NODE" -e '
  const t = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).tailscale;
  if (!t?.origin) process.exit(1);
  const s = t.socket;
  const valid = typeof s === "string" && require("node:path").isAbsolute(s) && !s.includes("\0") && Buffer.byteLength(s) <= 100;
  process.stdout.write((valid ? s : "") + "\0");
' "$CONFIG"); then
  if [ -n "$CONFIG_SOCK" ]; then SOCK="$CONFIG_SOCK"
  else
    config_set tailscale.socket "$("$NODE" -p 'JSON.stringify(process.argv[1])' "$SOCK")" \
      || printf '  Could not save the Tailscale socket path in %s.\n' "$CONFIG" >&2
  fi
  if command -v tailscale >/dev/null && tailscale serve status --json 2>/dev/null | "$NODE" -e '
    const status = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const target = `http://127.0.0.1:${process.argv[1]}`;
    process.exit(Object.values(status?.Web ?? {}).some(web => Object.values(web?.Handlers ?? {}).some(
      handler => handler?.Proxy === target || handler?.Proxy === target + "/")) ? 0 : 1);
  ' "$PORT" 2>/dev/null; then
    point_serve_at_socket
  fi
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
systemctl --user daemon-reload && systemctl --user enable homebase.service >/dev/null

if [ "$START" -eq 1 ]; then
  systemctl --user restart homebase.service
  for _ in $(seq 1 20); do
    "$NODE" -e 'fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "http://127.0.0.1:$PORT/" 2>/dev/null && { OK=1; break; }
    sleep 0.5
  done
  [ "${OK:-0}" -eq 1 ] || die "Homebase did not start; see: journalctl --user -u homebase -n 50"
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
