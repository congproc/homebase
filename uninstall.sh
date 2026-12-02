#!/usr/bin/env bash
# Remove Homebase for the current user (pass --purge to also remove settings and alert history).
set -euo pipefail
PURGE=0; [ "${1:-}" = "--purge" ] && PURGE=1
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/homebase.service"
APP=""; [ -f "$UNIT" ] && APP="$(sed -n 's/^WorkingDirectory=//p' "$UNIT")"

systemctl --user disable --now homebase.service 2>/dev/null || true
rm -rf "$UNIT" "${UNIT}.d"
systemctl --user daemon-reload
if [ -f "$HOME/.local/bin/homebase" ] && grep -q 'server/cli\.mjs' "$HOME/.local/bin/homebase" 2>/dev/null; then
  rm -f "$HOME/.local/bin/homebase"
fi

if [ -n "$APP" ] && [ -f "$APP/server/index.mjs" ] && [ ! -e "$APP/package-lock.json" ] && [ ! -d "$APP/src" ]; then
  rm -rf "$APP"; echo "Removed $APP"
elif [ -n "$APP" ]; then echo "Left $APP in place (source checkout)."; fi

if [ "$PURGE" -eq 1 ]; then
  rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/homebase" "$HOME/.local/state/homebase"
  echo "Removed settings and alert history."
fi
echo "Homebase user service removed."
[ -x /usr/local/sbin/homebase-power ] && printf 'Root integration is still installed. Remove it with:\n  sudo python3 %s/system/install-power.py --uninstall\n' "${APP:-<install dir>}"
command -v tailscale >/dev/null && tailscale serve status 2>/dev/null | grep -q ':8443' && echo "Tailscale still publishes port 8443. Remove only that route with: tailscale serve --https=8443 off" || true
