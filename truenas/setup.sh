#!/usr/bin/env bash
# Homebase TrueNAS SCALE bridge: guided one-command setup.
#
# Run from the Homebase repository or release folder on the TrueNAS SCALE shell,
# as a user that can run docker:
#
#   ./truenas/setup.sh
#
# Secrets are read with hidden input, written only to 0600 files under
# truenas/secrets/ or truenas/.env, and never printed, logged or passed on a
# command line.
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
ROOT_DIR=$(cd "$SCRIPT_DIR/.." && pwd)
SECRETS_DIR="$SCRIPT_DIR/secrets"
ENV_FILE="$SCRIPT_DIR/.env"
API_KEY_FILE="$SECRETS_DIR/truenas_api_key"
CA_FILE="$SECRETS_DIR/truenas_ca.crt"
CA_OVERRIDE="$SECRETS_DIR/compose.ca.yml"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
BRIDGE_CONTAINER=homebase-truenas
TS_CONTAINER=homebase-truenas-tailscale
CONTAINER_UID=1000 # "node" user inside the bridge image
WAIT_SECONDS=60

NON_INTERACTIVE=0
RESET_KEY=0
RESET_TS_KEY=0
STAGE="checking prerequisites"

usage() {
  cat <<'EOF'
Usage: ./truenas/setup.sh [options]

Guided setup for the Homebase TrueNAS SCALE bridge. It stores your TrueNAS API
key and Tailscale auth key in private (0600) files, builds and starts the
bridge with Docker Compose, then prints a pairing link for Fleet.

Options:
  --non-interactive     Do not prompt; take values from the environment (below).
  --reset-key           Replace the saved TrueNAS API key.
  --reset-tailscale-key Replace the saved Tailscale auth key.
  -h, --help            Show this help.

Re-running is safe: saved keys and settings are kept and offered as defaults.

Environment variables for --non-interactive (also used as defaults otherwise):
  HOMEBASE_TRUENAS_API_KEY_FILE  Path to a file containing the TrueNAS API key
                                 (required on first run; never pass the key itself).
  HOMEBASE_TS_AUTHKEY_FILE       Path to a file containing the Tailscale auth key
                                 (required on first run).
  TRUENAS_URL                    TrueNAS web UI address, e.g. https://truenas.local
  HOMEBASE_TAILSCALE_LOGIN       Your Tailscale login, e.g. you@example.com
  HOMEBASE_DISPLAY_NAME          Name shown in Fleet (default: truenas-scale)
  HOMEBASE_ALLOWED_ORIGINS       Your existing Fleet address, e.g.
                                 https://my-pc.tail1234.ts.net:8443 (optional)
  HOMEBASE_TAILSCALE_ORIGIN      Bridge HTTPS address (optional; detected
                                 automatically from Tailscale when empty)
  HOMEBASE_TRUENAS_CA_FILE       Path to a TrueNAS CA certificate PEM (optional)
  TRUENAS_ALLOW_CONTROLS         true to allow operator service/app controls
                                 (default: false)
EOF
}

say()  { printf '%s\n' "$*"; }
info() { printf '==> %s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die()  { printf 'Error: %s\n' "$*" >&2; exit 1; }

on_exit() {
  status=$?
  if [ "$status" -ne 0 ]; then
    {
      say ""
      say "Setup did not finish (while $STAGE)."
      say "Next steps:"
      say "  - Fix the problem above, then run ./truenas/setup.sh again. Saved keys are kept."
      say "  - Container status:  docker ps -a --filter name=homebase-truenas"
      say "  - Bridge logs:       docker logs --tail 50 $BRIDGE_CONTAINER"
      say "  - Tailscale logs:    docker logs --tail 50 $TS_CONTAINER"
      say "  - Manual steps:      docs/TRUENAS-BRIDGE.md (Advanced: manual setup)"
    } >&2
  fi
}
trap on_exit EXIT

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; trap - EXIT; exit 0 ;;
    --non-interactive) NON_INTERACTIVE=1 ;;
    --reset-key) RESET_KEY=1 ;;
    --reset-tailscale-key) RESET_TS_KEY=1 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done

if [ "$NON_INTERACTIVE" -eq 0 ] && [ ! -t 0 ]; then
  die "no terminal for prompts. Run in an interactive shell, or use --non-interactive (see --help)."
fi

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# Read KEY from truenas/.env without sourcing it (no code execution).
env_get() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed "s/^'\(.*\)'\$/\1/; s/^\"\(.*\)\"\$/\1/"
}

# Plain (visible) prompt with default. Usage: ask VAR "Question" "default"
ask() {
  _var=$1; _q=$2; _def=${3-}
  if [ "$NON_INTERACTIVE" -eq 1 ]; then
    printf -v "$_var" '%s' "$_def"
    return 0
  fi
  if [ -n "$_def" ]; then
    read -r -p "$_q [$_def]: " _ans || _ans=""
  else
    read -r -p "$_q: " _ans || _ans=""
  fi
  printf -v "$_var" '%s' "${_ans:-$_def}"
}

# Hidden prompt. Usage: ask_secret VAR "Question"
ask_secret() {
  _var=$1; _q=$2; _ans=""
  while [ -z "$_ans" ]; do
    read -r -s -p "$_q (input hidden): " _ans || _ans=""
    printf '\n' >&2
    [ -n "$_ans" ] || say "  A value is required." >&2
  done
  printf -v "$_var" '%s' "$_ans"
  _ans=""
}

# Reject characters that would break a single-quoted .env value or the file.
check_env_value() {
  case "$2" in
    *"'"*|*'
'*) die "$1 must not contain quotes or line breaks." ;;
  esac
}

# Write a secret value (from a shell variable, via builtin printf: never in ps).
write_secret() {
  _dest=$1; _val=$2
  ( umask 077; printf '%s\n' "$_val" > "$_dest.tmp" )
  chmod 600 "$_dest.tmp"
  mv -f "$_dest.tmp" "$_dest"
}

# Copy a secret file's first line into a 0600 file without exposing it.
copy_secret_file() {
  _src=$1; _dest=$2; _line=""
  [ -r "$_src" ] || die "cannot read $_src"
  IFS= read -r _line < "$_src" || [ -n "$_line" ] || die "$_src is empty"
  _line=$(printf '%s' "$_line" | tr -d '\r')
  [ -n "${_line//[[:space:]]/}" ] || die "$_src is empty"
  write_secret "$_dest" "$_line"
  _line=""
}

# The bridge container runs as uid 1000. When setup runs as root, hand it the files.
give_to_container() {
  if [ "$(id -u)" -eq 0 ]; then
    chown "$CONTAINER_UID:$CONTAINER_UID" "$@"
  elif [ "$(id -u)" -ne "$CONTAINER_UID" ]; then
    warn "$(basename "$1") is owned by uid $(id -u); the container reads it as uid $CONTAINER_UID. If the bridge cannot read it, run: sudo chown $CONTAINER_UID:$CONTAINER_UID $1"
  fi
}

compose() {
  if [ -f "$CA_OVERRIDE" ]; then
    "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" -f "$CA_OVERRIDE" "$@"
  else
    "${COMPOSE_CMD[@]}" -f "$COMPOSE_FILE" "$@"
  fi
}

# ---------------------------------------------------------------------------
# 1. Prerequisites
# ---------------------------------------------------------------------------

info "Checking Docker"
command -v docker >/dev/null 2>&1 || die "Docker was not found. On TrueNAS SCALE 24.10+ Docker is built in: open Apps in the web UI once (choose a pool) so the Docker service starts, then run this again from the TrueNAS shell."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 (docker compose) was not found. Install the Docker Compose plugin and run this again."
COMPOSE_CMD=(docker compose)
docker info >/dev/null 2>&1 || die "Cannot talk to Docker. Run this as root (sudo ./truenas/setup.sh) or as a user in the docker group, and make sure the Apps service is running."

[ -f "$COMPOSE_FILE" ] || die "missing $COMPOSE_FILE. Run this from the Homebase repository or release folder."

STAGE="checking the web dashboard build"
if [ ! -f "$ROOT_DIR/dist/index.html" ]; then
  if [ -d "$ROOT_DIR/node_modules" ] && command -v npm >/dev/null 2>&1; then
    info "Building the web dashboard (npm run build)"
    (cd "$ROOT_DIR" && npm run build)
  else
    die "the web dashboard is not built ($ROOT_DIR/dist is missing). Use a Homebase release folder, or run 'npm ci && npm run build' in the repository first."
  fi
fi

mkdir -p "$SECRETS_DIR"
chmod 700 "$SECRETS_DIR"

# ---------------------------------------------------------------------------
# 2. TrueNAS API key
# ---------------------------------------------------------------------------

STAGE="saving the TrueNAS API key"
if [ -s "$API_KEY_FILE" ] && [ "$RESET_KEY" -eq 0 ]; then
  info "Keeping the saved TrueNAS API key (use --reset-key to replace it)"
else
  if [ -n "${HOMEBASE_TRUENAS_API_KEY_FILE-}" ]; then
    copy_secret_file "$HOMEBASE_TRUENAS_API_KEY_FILE" "$API_KEY_FILE"
  elif [ "$NON_INTERACTIVE" -eq 1 ]; then
    die "set HOMEBASE_TRUENAS_API_KEY_FILE to a file containing the TrueNAS API key."
  else
    say ""
    say "Create an API key in the TrueNAS web UI: account menu (top right) > API Keys > Add."
    say "Name it homebase-bridge. Copy the key and paste it here."
    ask_secret API_KEY "TrueNAS API key"
    write_secret "$API_KEY_FILE" "$API_KEY"
    API_KEY=""
  fi
  info "Saved TrueNAS API key to truenas/secrets/truenas_api_key (0600)"
fi
chmod 600 "$API_KEY_FILE"
give_to_container "$API_KEY_FILE"

# ---------------------------------------------------------------------------
# 3. Settings and Tailscale auth key (compose reads these from truenas/.env)
# ---------------------------------------------------------------------------

STAGE="collecting settings"
TS_AUTHKEY_VALUE=$(env_get TS_AUTHKEY)
if [ -n "$TS_AUTHKEY_VALUE" ] && [ "$RESET_TS_KEY" -eq 0 ]; then
  info "Keeping the saved Tailscale auth key (use --reset-tailscale-key to replace it)"
elif [ -n "${HOMEBASE_TS_AUTHKEY_FILE-}" ]; then
  [ -r "$HOMEBASE_TS_AUTHKEY_FILE" ] || die "cannot read HOMEBASE_TS_AUTHKEY_FILE"
  IFS= read -r TS_AUTHKEY_VALUE < "$HOMEBASE_TS_AUTHKEY_FILE" || [ -n "$TS_AUTHKEY_VALUE" ] || die "HOMEBASE_TS_AUTHKEY_FILE is empty"
  TS_AUTHKEY_VALUE=$(printf '%s' "$TS_AUTHKEY_VALUE" | tr -d '\r[:space:]')
elif [ "$NON_INTERACTIVE" -eq 1 ]; then
  die "set HOMEBASE_TS_AUTHKEY_FILE to a file containing a Tailscale auth key."
else
  say ""
  say "Create a Tailscale auth key at https://login.tailscale.com/admin/settings/keys"
  say "(Generate auth key; it starts with tskey-auth-)."
  ask_secret TS_AUTHKEY_VALUE "Tailscale auth key"
fi
[ -n "$TS_AUTHKEY_VALUE" ] || die "a Tailscale auth key is required."
check_env_value "Tailscale auth key" "$TS_AUTHKEY_VALUE"

default_truenas_url() {
  _ip=$(hostname -I 2>/dev/null | awk '{print $1}') || _ip=""
  [ -n "$_ip" ] && printf 'https://%s' "$_ip"
}

[ "$NON_INTERACTIVE" -eq 1 ] || say ""
_url_def=${TRUENAS_URL:-$(env_get TRUENAS_URL)}
[ -n "$_url_def" ] || _url_def=$(default_truenas_url || true)
ask TRUENAS_URL_VALUE "TrueNAS web UI address" "$_url_def"
[ -n "$TRUENAS_URL_VALUE" ] || die "a TrueNAS address is required (e.g. https://truenas.local)."
case "$TRUENAS_URL_VALUE" in
  https://*|http://127.0.0.1*|http://localhost*) ;;
  *) die "TrueNAS address must start with https:// (got: $TRUENAS_URL_VALUE)." ;;
esac

ask LOGIN_VALUE "Your Tailscale login (email)" \
  "${HOMEBASE_TAILSCALE_LOGIN:-$(env_get HOMEBASE_TAILSCALE_LOGIN)}"
[ -n "$LOGIN_VALUE" ] || die "your Tailscale login is required (it becomes the bridge owner)."

_name_def=${HOMEBASE_DISPLAY_NAME:-$(env_get HOMEBASE_DISPLAY_NAME)}
ask DISPLAY_NAME_VALUE "Name to show in Fleet" "${_name_def:-truenas-scale}"

ask ALLOWED_ORIGINS_VALUE "Your existing Fleet address, if any (e.g. https://my-pc.tailnet.ts.net:8443)" \
  "${HOMEBASE_ALLOWED_ORIGINS:-$(env_get HOMEBASE_ALLOWED_ORIGINS)}"

ORIGIN_VALUE=${HOMEBASE_TAILSCALE_ORIGIN:-$(env_get HOMEBASE_TAILSCALE_ORIGIN)}

_controls_def=${TRUENAS_ALLOW_CONTROLS:-$(env_get TRUENAS_ALLOW_CONTROLS)}
ALLOW_CONTROLS_VALUE=${_controls_def:-false}
TRANSPORT_VALUE=$(env_get TRUENAS_TRANSPORT)
TRANSPORT_VALUE=${TRANSPORT_VALUE:-auto}

# ---------------------------------------------------------------------------
# 4. Optional CA certificate
# ---------------------------------------------------------------------------

STAGE="saving the CA certificate"
CA_SRC=${HOMEBASE_TRUENAS_CA_FILE-}
if [ -z "$CA_SRC" ] && [ "$NON_INTERACTIVE" -eq 0 ]; then
  if [ -f "$CA_FILE" ]; then
    _ca_prompt="New CA certificate path (Enter keeps the saved one)"
  else
    _ca_prompt="Path to TrueNAS CA certificate PEM, if your web UI uses a local CA (Enter to skip)"
  fi
  ask CA_SRC "$_ca_prompt" ""
fi
if [ -n "$CA_SRC" ]; then
  [ -r "$CA_SRC" ] || die "cannot read CA certificate: $CA_SRC"
  grep -q -- '-----BEGIN CERTIFICATE-----' "$CA_SRC" || die "$CA_SRC is not a PEM certificate."
  ( umask 077; cp "$CA_SRC" "$CA_FILE.tmp" )
  chmod 600 "$CA_FILE.tmp"
  mv -f "$CA_FILE.tmp" "$CA_FILE"
  info "Saved CA certificate to truenas/secrets/truenas_ca.crt"
fi
if [ -f "$CA_FILE" ]; then
  give_to_container "$CA_FILE"
  # Compose override that mounts the CA (keeps docker-compose.yml unchanged).
  ( umask 077; cat > "$CA_OVERRIDE" <<'EOF'
# Generated by truenas/setup.sh: mounts the pinned TrueNAS CA certificate.
services:
  homebase-truenas:
    volumes:
      - ./secrets/truenas_ca.crt:/run/secrets/truenas_ca.crt:ro
EOF
  )
  CA_ENV_VALUE=/run/secrets/truenas_ca.crt
else
  rm -f "$CA_OVERRIDE"
  CA_ENV_VALUE=""
fi

# ---------------------------------------------------------------------------
# Write truenas/.env (0600; contains the Tailscale auth key)
# ---------------------------------------------------------------------------

write_env() {
  for _pair in \
    "TRUENAS_URL=$TRUENAS_URL_VALUE" \
    "HOMEBASE_TAILSCALE_LOGIN=$LOGIN_VALUE" \
    "HOMEBASE_DISPLAY_NAME=$DISPLAY_NAME_VALUE" \
    "HOMEBASE_ALLOWED_ORIGINS=$ALLOWED_ORIGINS_VALUE" \
    "HOMEBASE_TAILSCALE_ORIGIN=$ORIGIN_VALUE" \
    "TRUENAS_ALLOW_CONTROLS=$ALLOW_CONTROLS_VALUE" \
    "TRUENAS_TRANSPORT=$TRANSPORT_VALUE" \
    "TRUENAS_CA_FILE=$CA_ENV_VALUE"; do
    check_env_value "${_pair%%=*}" "${_pair#*=}"
  done
  (
    umask 077
    {
      printf '# Generated by truenas/setup.sh. Private: contains the Tailscale auth key.\n'
      printf "TS_AUTHKEY='%s'\n" "$TS_AUTHKEY_VALUE"
      printf "TRUENAS_URL='%s'\n" "$TRUENAS_URL_VALUE"
      printf "HOMEBASE_TAILSCALE_LOGIN='%s'\n" "$LOGIN_VALUE"
      printf "HOMEBASE_DISPLAY_NAME='%s'\n" "$DISPLAY_NAME_VALUE"
      printf "HOMEBASE_ALLOWED_ORIGINS='%s'\n" "$ALLOWED_ORIGINS_VALUE"
      printf "HOMEBASE_TAILSCALE_ORIGIN='%s'\n" "$ORIGIN_VALUE"
      printf "TRUENAS_ALLOW_CONTROLS='%s'\n" "$ALLOW_CONTROLS_VALUE"
      printf "TRUENAS_TRANSPORT='%s'\n" "$TRANSPORT_VALUE"
      printf "TRUENAS_CA_FILE='%s'\n" "$CA_ENV_VALUE"
    } > "$ENV_FILE.tmp"
  )
  chmod 600 "$ENV_FILE.tmp"
  mv -f "$ENV_FILE.tmp" "$ENV_FILE"
}

STAGE="writing truenas/.env"
write_env
info "Saved settings to truenas/.env (0600)"

# ---------------------------------------------------------------------------
# 5. Start Tailscale, learn the bridge address, then build and start the bridge
# ---------------------------------------------------------------------------

STAGE="starting the Tailscale sidecar"
info "Starting Tailscale sidecar"
compose up -d tailscale

if [ -z "$ORIGIN_VALUE" ]; then
  info "Waiting for Tailscale to come online (up to ${WAIT_SECONDS}s)"
  _dns=""
  _i=0
  while [ "$_i" -lt "$WAIT_SECONDS" ]; do
    # Self comes before Peer in `tailscale status --json`, so the first DNSName is ours.
    _dns=$(docker exec "$TS_CONTAINER" tailscale status --json 2>/dev/null \
      | sed -n 's/.*"DNSName": *"\([^"]*\)".*/\1/p' | head -n 1) || _dns=""
    _dns=${_dns%.}
    [ -n "$_dns" ] && break
    sleep 2
    _i=$((_i + 2))
  done
  [ -n "$_dns" ] || die "Tailscale did not come online. Check that the auth key is valid and not expired (re-run with --reset-tailscale-key to replace it)."
  ORIGIN_VALUE="https://$_dns:8443"
  write_env
  info "Bridge address: $ORIGIN_VALUE"
fi

STAGE="building and starting the bridge"
info "Building and starting the Homebase bridge (first build can take a few minutes)"
compose up -d --build

STAGE="waiting for the bridge to start"
info "Waiting for the bridge to become healthy (up to ${WAIT_SECONDS}s)"
_i=0
_state=""
while [ "$_i" -lt "$WAIT_SECONDS" ]; do
  _state=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$BRIDGE_CONTAINER" 2>/dev/null) || _state=""
  case "$_state" in
    "running healthy") break ;;
    exited*|dead*) die "the bridge container stopped (state: $_state). See: docker logs --tail 50 $BRIDGE_CONTAINER" ;;
  esac
  sleep 2
  _i=$((_i + 2))
done
case "$_state" in
  "running healthy") info "Bridge is healthy" ;;
  running*) warn "the bridge is running but not reported healthy yet (state: $_state); continuing." ;;
  *) die "the bridge did not start (state: ${_state:-missing})." ;;
esac

# ---------------------------------------------------------------------------
# 6. Pair
# ---------------------------------------------------------------------------

STAGE="creating the pairing link"
say ""
docker exec "$BRIDGE_CONTAINER" node server/truenas-bridge.mjs --pair
say ""
say "Done. Open Fleet on your phone and tap Add, then paste the pairing link above"
say "(or scan the QR code)."
say "The bridge is also reachable directly at $ORIGIN_VALUE/fleet"
if [ -f "$CA_OVERRIDE" ]; then
  say ""
  say "Note: a pinned CA is in use. For manual compose commands, add"
  say "  -f truenas/secrets/compose.ca.yml  (or just re-run ./truenas/setup.sh)."
fi
STAGE="finished"
