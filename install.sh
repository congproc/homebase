#!/usr/bin/env bash
# Install Homebase as a systemd user service on Linux (Node.js 22.13+).
# Options: --in-place | --prefix DIR | --port N | --no-start | --linger | --tailscale | --fleet ORIGIN | --local-only | --with-power
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${HOMEBASE_PREFIX:-$HOME/.local/share/homebase}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/homebase"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
IN_PLACE=0 START=1 LINGER=0 TAILSCALE=0 LOCAL_ONLY=0 POWER=0 PORT=""
FLEET_ORIGINS=()
die() { echo "error: $*" >&2; exit 1; }
say() { printf '\033[1;32m›\033[0m %s\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) [ $# -ge 2 ] || die "--prefix needs a directory"; PREFIX="$2"; shift ;;
    --in-place) IN_PLACE=1 ;;
    --port) [ $# -ge 2 ] || die "--port needs a port number"; PORT="$2"; shift ;;
    --no-start) START=0 ;;
    --linger) LINGER=1 ;;
    --tailscale) TAILSCALE=1 ;;
    --fleet|--allow-origin)
      [ $# -ge 2 ] || die "$1 needs a Fleet origin or machine name (e.g. cong-home or https://cong-home.tail1234.ts.net:8443)"
      FLEET_ORIGINS+=("$2"); TAILSCALE=1; shift ;;
    --local-only) LOCAL_ONLY=1 ;;
    --with-power) POWER=1 ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac; shift
done
if [ "$LOCAL_ONLY" -eq 1 ] && [ "$TAILSCALE" -eq 1 ]; then
  die "--local-only cannot be combined with --tailscale or --fleet."
fi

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
  IFS=' ' read -r LEGACY_PORT UNIT_PORT REMOTE ORIGIN_PORT UNIT_ORIGIN UNIT_SOCKET EXPECT_SOCKET &&
  IFS= read -r -d '' CONFIG_SOCK
} < <(printf '%s' "$UNIT_ENV" | "$NODE" -e '
  const fs = require("node:fs");
  const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  // systemctl may quote an entire assignment or just its value.
  const words = fs.readFileSync(0, "utf8").match(/(?:[^\s"\x27\\]|\\[\s\S]|"(?:[^"\\]|\\[\s\S])*"|\x27(?:[^\x27\\]|\\[\s\S])*\x27)+/g) ?? [];
  const env = new Map(words.map(word => word.replace(/\\([\s\S])|["\x27]/g, (_, escaped) => escaped ?? "").split(/=(.*)/s, 2)));
  const unitOrigin = env.get("HOMEBASE_TAILSCALE_ORIGIN");
  const origin = unitOrigin || config.tailscale?.origin;
  let originPort = 0;
  if (origin) {
    try {
      const url = new URL(origin);
      if (url.protocol === "https:") originPort = url.port || 443;
      if (url.protocol === "http:") originPort = url.port || 80;
    } catch {}
  }
  const login = env.get("HOMEBASE_TAILSCALE_LOGIN") || config.tailscale?.login;
  const roles = config.access?.roles;
  let isRole = r => r === "viewer" || r === "operator" || r === "owner";
  try { ({isRole} = require(process.argv[2])); } catch {}
  const hasRole = roles && typeof roles === "object" && !Array.isArray(roles) &&
    Object.entries(roles).some(([name, role]) => name.length > 0 && name.length <= 254 && isRole(role));
  const expectSocket = origin && (login || hasRole);
  const unitPort = env.get("HOMEBASE_PORT");
  const port = Number(unitPort || config.port) || 8787;
  const unitSocket = env.get("HOMEBASE_SERVE_SOCKET");
  const socket = unitSocket || config.tailscale?.socket;
  const valid = typeof socket === "string" && require("node:path").isAbsolute(socket) && !socket.includes("\0") && Buffer.byteLength(socket) <= 100;
  const settings = [port, Number(Boolean(unitPort)), Number(Boolean(origin)), Number(originPort),
    Number(Boolean(unitOrigin)), Number(Boolean(unitSocket)), Number(Boolean(expectSocket))];
  process.stdout.write(settings.join(" ") + "\n" + (valid ? socket : "") + "\0");
' "$READ_CONFIG" "$SRC/server/authz.mjs") || die "could not read $READ_CONFIG"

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

has_controlling_terminal() {
  # Test-only override so the stubbed sudo prompt can run without a terminal.
  case "${HOMEBASE_INSTALL_INTERACTIVE:-}" in
    0) return 1 ;;
    1) return 0 ;;
  esac
  { true </dev/tty; } 2>/dev/null
}

sudo_with_terminal() {
  if [ "${HOMEBASE_INSTALL_INTERACTIVE:-}" = 1 ]; then
    sudo "$@"
  else
    sudo "$@" </dev/tty
  fi
}

SERVE_ERRORS=()
try_serve() {
  local error
  if error=$("$@" 2>&1 1>&3); then
    printf '%s\n' "${SERVE_ERRORS[@]}" "$error" | sed '/^[[:space:]]*$/d' >&2
    return 0
  fi
  SERVE_ERRORS+=("$error")
  return 1
}

point_serve_at_socket() {
  local -a serve=(tailscale serve --bg "--https=$SERVE_PORT" "unix:$SOCK")
  if try_serve "${serve[@]}" || try_serve sudo -n "${serve[@]}"; then return 0; fi
  if has_controlling_terminal; then
    printf '%s\n' 'Tailscale requires sudo to point Serve at the private Homebase socket.' >&2
    try_serve sudo_with_terminal "${serve[@]}"
  else
    return 1
  fi
}

serve_recovery_block() {
  local fix="$1" detail="$2" fallback="${3:-}"
  {
    printf '\n%s\n' '--- Homebase 2.0 needs a one-time sudo step ---'
    printf '%s\n' "$fix" "$detail" \
      'Homebase 2.0 serves remote access from a private socket. Tailscale requires root for socket targets.'
    if [ -n "$fallback" ]; then printf 'Or run once: %s and then re-run the same command.\n' "$fallback"; fi
    printf '%s\n' "${SERVE_ERRORS[@]}" | sed '/^[[:space:]]*$/d'
    if [ "${#SERVE_ERRORS[@]}" -gt 0 ] &&
      ! grep -Eiq '401|403|permission|operator|access denied|serve config denied|not permitted|not authorized|must be root|requires root' <<< "${SERVE_ERRORS[0]}"; then
      printf '%s\n' 'tailscale version'
      tailscale version || true
      printf '%s\n' 'Upgrade Tailscale if needed. Unix targets require a newer Tailscale (1.104 verified, 1.80.3 lacks support).'
    fi
    printf '%s\n' "$fix" '--- end ---'
  } >&2
}

report_unrestarted_checkout() {
  local git_prefix
  [ "$IN_PLACE" -eq 1 ] && git_prefix="$(git -C "$SRC" rev-parse --show-prefix 2>/dev/null)" && [ -z "$git_prefix" ] || return 1
  if ! has_controlling_terminal && restore_previous_checkout; then
    printf '%s\n' 'Restored the previous checkout. The service was not restarted.' >&2
  else
    printf '%s\n' 'The files on disk are already the new version. The service was not restarted.' >&2
  fi
}

abort_serve_migration() {
  local command
  if report_unrestarted_checkout; then
    printf -v command 'cd %q && git pull --ff-only && ./install.sh --in-place' "$SRC"
  else
    command='curl -fsSL https://raw.githubusercontent.com/congproc/homebase/main/get.sh | bash'
    if [ "$TAILSCALE" -eq 1 ]; then command+=' -s --'; fi
  fi
  if [ "$TAILSCALE" -eq 1 ]; then command+=' --tailscale'; fi
  serve_recovery_block "Open a terminal on the server and run: $command — it will ask for your sudo password." "$1" "${2:-}"
  exit 1
}

abort_serve_check() {
  report_unrestarted_checkout || true
  {
    printf '\n%s\n' '--- Homebase cannot migrate Tailscale Serve ---'
    printf '%s\n' "$1" "$2" "$1" '--- end ---'
  } >&2
  exit 1
}

read_serve_target() {
  tailscale serve status --json | "$NODE" -e '
    const [socket, legacy, originPort] = process.argv.slice(1);
    let status;
    try { status = JSON.parse(require("node:fs").readFileSync(0, "utf8").trim() || "{}"); }
    catch { process.exit(1); }
    const isMap = value => value && typeof value === "object" && !Array.isArray(value);
    const web = status?.Web ?? {};
    if ((status !== null && !isMap(status)) || !isMap(web)) process.exit(1);
    const legacyPorts = [], socketPorts = [];
    const proxyTargets = new Set();
    for (const [hostPort, entry] of Object.entries(web)) {
      const handlers = entry?.Handlers ?? {};
      const port = Number(hostPort.match(/:([0-9]+)$/)?.[1]);
      if (!isMap(entry) || !isMap(handlers) || !(port >= 1 && port <= 65535)) process.exit(1);
      const targets = Object.values(handlers).map(handler => handler?.Proxy);
      if (targets.includes(legacy) || targets.includes(legacy + "/")) legacyPorts.push(port);
      if (targets.includes(socket)) socketPorts.push(port);
      for (const target of targets) if (typeof target === "string" && target) proxyTargets.add(target);
    }
    const bestPort = ports => ports.find(port => port === Number(originPort)) ?? ports[0];
    if (legacyPorts.length) console.log("legacy", bestPort(legacyPorts));
    else if (socketPorts.length) console.log("socket", bestPort(socketPorts));
    else {
      console.log("other", 8443);
      if (!Object.keys(web).length) console.log("Remote access is not configured in Tailscale Serve.");
      else if (!proxyTargets.size) console.log("Tailscale Serve has no proxy targets configured.");
      else {
        console.log("Current Tailscale Serve proxy targets:");
        for (const target of proxyTargets) console.log("  " + JSON.stringify(target).slice(1, -1));
      }
    }
  ' "unix:$SOCK" "$LEGACY_TARGET" "$ORIGIN_PORT"
}

resolve_fleet_origin() {
  "$NODE" -e '
    const [raw, tsHost, servePort] = process.argv.slice(1);
    const input = String(raw || "").trim();
    const labelRe = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    const exactHttps = value => {
      if (!value || value.includes("*") || /\s/.test(value)) return null;
      let url;
      try { url = new URL(value); } catch { return null; }
      if (url.protocol !== "https:" || url.origin !== value || url.username || url.password) return null;
      return url.origin;
    };
    const direct = exactHttps(input);
    if (direct) { console.log(direct); process.exit(0); }
    const m = /^([a-z0-9-]+)(?::([0-9]+))?$/i.exec(input);
    if (m && tsHost) {
      const host = m[1].toLowerCase();
      const labels = tsHost.toLowerCase().replace(/\.$/, "").split(".");
      if (labelRe.test(host) && labels.length >= 3 && labels.at(-2) === "ts" && labels.at(-1) === "net") {
        const port = m[2] ? Number(m[2]) : Number(servePort) || 8443;
        if (port >= 1 && port <= 65535) {
          const tailnet = labels.slice(1).join(".");
          const origin = port === 443 ? `https://${host}.${tailnet}` : `https://${host}.${tailnet}:${port}`;
          if (exactHttps(origin)) { console.log(origin); process.exit(0); }
        }
      }
    }
    process.exit(1);
  ' "$1" "$2" "$3"
}

read_tty_line() {
  local prompt="$1" reply=""
  if [ "${HOMEBASE_INSTALL_INTERACTIVE:-}" = 1 ]; then
    printf '%s' "$prompt" >&2
    IFS= read -r reply || true
  else
    printf '%s' "$prompt" >/dev/tty 2>/dev/null || printf '%s' "$prompt" >&2
    IFS= read -r reply </dev/tty || true
  fi
  printf '%s' "$reply"
}

TS_HOST="" TS_LOGIN="" SERVE_REPOINTED=0 SERVE_DEFERRED=0
RESOLVED_FLEET_ORIGINS=()
if [ "$TAILSCALE" -eq 0 ] && [ "$LOCAL_ONLY" -eq 0 ] && [ "$REMOTE" -eq 0 ] && has_controlling_terminal && command -v tailscale >/dev/null; then
  if read -r DETECTED_HOST DETECTED_LOGIN < <(tailscale status --json 2>/dev/null | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s),u=j.User?.[j.Self?.UserID];const h=(j.Self?.DNSName||"").replace(/\.$/,""),l=u?.LoginName||"";if(h&&l)console.log(h,l);}catch{}})') && [ -n "${DETECTED_HOST:-}" ] && [ -n "${DETECTED_LOGIN:-}" ]; then
    ANSWER="$(read_tty_line "Tailscale detected ($DETECTED_HOST). Enable private tailnet HTTPS access? [Y/n] ")"
    if [[ ! "$ANSWER" =~ ^[Nn] ]]; then
      TAILSCALE=1
      FLEET_ANSWER="$(read_tty_line "Allow a Fleet hub to see this machine? (e.g. cong-home, or Enter to skip): ")"
      if [ -n "$FLEET_ANSWER" ]; then
        FLEET_ORIGINS+=("$FLEET_ANSWER")
      fi
    fi
  fi
fi

if [ "$REMOTE" -eq 1 ] || [ "$TAILSCALE" -eq 1 ]; then
  if ! command -v tailscale >/dev/null; then
    [ "$TAILSCALE" -eq 0 ] || die "--tailscale: tailscale is not installed."
    printf '%s\n' 'warning: Tailscale is not installed. Remote access cannot work without Tailscale.' >&2
  else
    SERVE_MATCH="$(read_serve_target)" ||
      abort_serve_check 'Check that `tailscale serve status --json` works, then re-run the update.' 'Cannot verify Tailscale Serve.'
    read -r SERVE_TARGET SERVE_PORT <<< "$SERVE_MATCH"
    if [ "$ORIGIN_PORT" != 0 ] && [ "$ORIGIN_PORT" != "$SERVE_PORT" ] &&
      { [ "$SERVE_TARGET" != other ] || { [ "$TAILSCALE" -eq 1 ] && [ "$UNIT_ORIGIN" -eq 1 ]; }; }; then
      ORIGIN_LOCATION="the Homebase config ($CONFIG)"
      if [ "$UNIT_ORIGIN" -eq 1 ]; then ORIGIN_LOCATION='the systemd unit drop-in'; fi
      abort_serve_check "Make the Tailscale origin port ($ORIGIN_PORT) match the Serve HTTPS port ($SERVE_PORT) in $ORIGIN_LOCATION, then re-run the update." \
        'Homebase stopped before changing Serve or restarting the service.'
    fi
    if [ "$TAILSCALE" -eq 1 ]; then
      read -r TS_HOST TS_LOGIN < <(tailscale status --json | "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s),u=j.User?.[j.Self.UserID];console.log(j.Self.DNSName.replace(/\.$/,""),u?.LoginName||"")})') \
        || die "--tailscale: could not read tailscale status (is it logged in?)."
      [ -n "$TS_LOGIN" ] || die "--tailscale: this device has no user login (tagged devices are not supported)."
      REMOTE=1
      EXPECT_SOCKET=1
    fi
    if [ "${#FLEET_ORIGINS[@]}" -gt 0 ]; then
      for RAW_FLEET in "${FLEET_ORIGINS[@]}"; do
        RESOLVED="$(resolve_fleet_origin "$RAW_FLEET" "$TS_HOST" "$SERVE_PORT")" \
          || die "--fleet: invalid origin '$RAW_FLEET' (expected a machine name like cong-home or exact https://host[:port])."
        RESOLVED_FLEET_ORIGINS+=("$RESOLVED")
      done
    fi
    if [ "$SERVE_TARGET" = legacy ] || { [ "$TAILSCALE" -eq 1 ] && [ "$SERVE_TARGET" = other ]; }; then
      printf -v SERVE_COMMAND 'sudo tailscale serve --bg --https=%s %q' "$SERVE_PORT" "unix:$SOCK"
      if point_serve_at_socket 3>&1; then
        SERVE_REPOINTED=1
        if [ "$SERVE_TARGET" = legacy ]; then
          trap 'if [ "$?" -ne 0 ]; then
            printf "If you roll back to Homebase 1.17, restore the previous Serve target with: tailscale serve --bg --https=%s %s\n" "$SERVE_PORT" "$LEGACY_TARGET" >&2
          fi' EXIT
        fi
      elif [ "$SERVE_TARGET" = legacy ]; then
        abort_serve_migration 'Tailscale Serve could not be pointed at the private socket.' "$SERVE_COMMAND"
      else
        SERVE_DEFERRED=1
      fi
    elif [ "$SERVE_TARGET" = other ]; then
      WARNING_PORT="$ORIGIN_PORT"
      if [ "$WARNING_PORT" -eq 0 ]; then WARNING_PORT=8443; fi
      printf '\n%s\n%s\n%s\n%s\n' '--- Homebase: check Tailscale Serve ---' \
        'Homebase 2.0 refuses remote requests over TCP.' "${SERVE_MATCH#*$'\n'}" \
        'Run this command on the server to point Serve at the private socket:' >&2
      printf 'sudo tailscale serve --bg --https=%s %q\n%s\n' "$WARNING_PORT" "unix:$SOCK" '--- end ---' >&2
    fi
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
if [ "$UNIT_PORT" -eq 1 ]; then
  if [ -n "$PORT" ]; then
    printf 'note: HOMEBASE_PORT=%s in the systemd unit overrides --port %s; edit the drop-in to change the port.\n' "$LEGACY_PORT" "$PORT" >&2
  fi
  PORT="$LEGACY_PORT"
else
  PORT="${PORT:-$LEGACY_PORT}"
fi

if [ -n "$TS_HOST" ]; then
  TS_ORIGIN="https://$TS_HOST"
  if [ "$SERVE_PORT" != 443 ]; then TS_ORIGIN+=":$SERVE_PORT"; fi
  config_set tailscale.origin "$("$NODE" -p 'JSON.stringify(process.argv[1])' "$TS_ORIGIN")"
  config_set tailscale.login "$("$NODE" -p 'JSON.stringify(process.argv[1])' "$TS_LOGIN")"
  say "Tailnet access: $TS_ORIGIN (owner: $TS_LOGIN)"
fi
if [ "$REMOTE" -eq 1 ] && [ "$UNIT_SOCKET" -eq 0 ] && [ -z "$CONFIG_SOCK" ]; then
  config_set tailscale.socket "$("$NODE" -p 'JSON.stringify(process.argv[1])' "$SOCK")"
fi
if [ "${#RESOLVED_FLEET_ORIGINS[@]}" -gt 0 ]; then
  "$NODE" -e '
    const fs = require("node:fs");
    const [file, ...add] = process.argv.slice(1);
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.access = cfg.access && typeof cfg.access === "object" && !Array.isArray(cfg.access) ? cfg.access : {};
    const cur = Array.isArray(cfg.access.allowedOrigins) ? cfg.access.allowedOrigins : [];
    for (const origin of add) if (!cur.includes(origin)) cur.push(origin);
    cfg.access.allowedOrigins = cur;
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", {mode: 0o600});
  ' "$CONFIG" "${RESOLVED_FLEET_ORIGINS[@]}"
  for ALLOWED_FLEET in "${RESOLVED_FLEET_ORIGINS[@]}"; do
    say "Fleet access allowed for: $ALLOWED_FLEET"
  done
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

if [ -f "$APP/server/cli.mjs" ]; then
  BIN_DIR="$HOME/.local/bin"
  mkdir -p "$BIN_DIR"
  cat > "$BIN_DIR/homebase" <<CLI
#!/usr/bin/env bash
export HOMEBASE_CONFIG="$CONFIG"
exec "$NODE" "$APP/server/cli.mjs" "\$@"
CLI
  chmod 0755 "$BIN_DIR/homebase"
fi

if [ "$START" -eq 1 ]; then
  systemctl --user restart homebase.service
  OK=0
  for _ in $(seq 1 20); do
    if "$NODE" -e 'fetch(process.argv[1]).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' "http://127.0.0.1:$PORT/" 2>/dev/null; then
      OK=1
      if [ "$EXPECT_SOCKET" -eq 0 ] || [ -S "$SOCK" ]; then break; fi
    else
      OK=0
    fi
    sleep 0.5
  done
  [ "$OK" -eq 1 ] || die "Homebase did not start; see: journalctl --user -u homebase -n 50"
  if [ "$EXPECT_SOCKET" -eq 1 ] && [ ! -S "$SOCK" ]; then
    printf 'warning: Homebase started, but the private Serve socket %s did not appear. See journalctl --user -u homebase -n 50\n' "$SOCK" >&2
  fi
  say "Homebase is running: http://127.0.0.1:$PORT"
elif [ "$SERVE_REPOINTED" -eq 1 ]; then
  say "Serve now targets the private socket; restart Homebase to finish: systemctl --user restart homebase"
fi

if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo no)" != yes ]; then
  if [ "$LINGER" -eq 1 ]; then
    loginctl enable-linger "$USER" && say "Homebase will now start at boot, even before you log in." || echo "  Could not enable start-at-boot as $USER. Run once: sudo loginctl enable-linger $USER"
  else echo "  Note: Homebase runs only while you are logged in. To start it at boot: loginctl enable-linger $USER"; fi
fi

POWER_CMD="sudo python3 $APP/system/install-power.py --user $USER"
if [ "$POWER" -eq 1 ]; then
  say "Installing the root integration (sleep scheduling, system services)"
  sudo_with_terminal python3 "$APP/system/install-power.py" --user "$USER"
else printf '  Optional: sleep scheduling and system-service control need a one-time root setup:\n    %s\n' "$POWER_CMD"; fi
echo "  Settings: $CONFIG   Logs: journalctl --user -u homebase"
if [ "${#RESOLVED_FLEET_ORIGINS[@]}" -gt 0 ] && [ "$SERVE_DEFERRED" -eq 0 ]; then
  say "Ready in Fleet: open ${RESOLVED_FLEET_ORIGINS[0]}/fleet and tap Find on tailnet (or Add machine)."
fi
if [ "$SERVE_DEFERRED" -eq 1 ]; then
  serve_recovery_block "$SERVE_COMMAND" 'Homebase is installed. Run this command once to enable tailnet access.'
fi
trap - EXIT
