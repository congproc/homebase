# In-app settings API (`/api/v1/settings`)

Lets the owner change common settings from the dashboard instead of editing
`~/.config/homebase/config.json`. Same transport rules as `/api/v1/setup` and
`/api/v1/fleet/origins`: same-origin only, never in `FLEET_READ_PATHS`, **owner**
role, and POST requires `X-Server-Token` + `X-Homebase-Host`.

## GET `/api/v1/settings` (owner)

Response `data` (inside the normal v1 envelope):

```jsonc
{
  "general": {
    "displayName": "cong-chan-linux" | null,   // null = not set (hostname is used)
    "hostname": "cong-chan-linux"              // os.hostname(), for the placeholder
  },
  "energy": {
    "plug": {"host": "192.168.1.54", "email": "me@example.com", "hasPassword": true} | null,
    "tariff": {
      "preset": "evn" | "flat" | "custom" | "none",  // custom = tiers object in the file (read-only from the UI)
      "pricePerKwh": 3000 | null,                   // flat only
      "currency": "VND" | "",
      "vat": 0.08 | null                            // fraction, 0..1
    },
    "householdKwh": 250 | 0
  },
  "features": {"docker": null, "tmux": null, "ai": null, "traffic": null, "energy": null, "gpu": false},
                                                 // null = automatic, true/false = forced
  "discovery": {"enabled": true},
  "restart": {"supported": true}                 // true when running under systemd (INVOCATION_ID set)
}
```

The Tapo **password is never returned**, logged, audited or echoed in errors.

## POST `/api/v1/settings` (owner)

Body is one of:

```jsonc
{"action": "save", "section": "general",   "displayName": "Home server"}   // "" resets to hostname; ≤64 chars, no control chars
{"action": "save", "section": "energy",
   "plug": {"host": "192.168.1.54", "email": "me@example.com", "password": "…"} | null,
                                           // password omitted/"" = keep stored password; plug null = remove the plug
   "tariff": {"preset": "evn" | "flat" | "none" | "custom", "pricePerKwh": 3000, "currency": "VND", "vat": 0.08},
                                           // "custom" = leave the file's custom tiers untouched
   "householdKwh": 250}
{"action": "save", "section": "features",  "overrides": {"docker": null, "gpu": false}}  // only FEATURE_IDS; null removes the override
{"action": "save", "section": "discovery", "enabled": false}
{"action": "test-plug", "host": "192.168.1.54", "email": "me@example.com", "password": "…"}
                                           // password omitted = use the stored one, only if host+email match the stored plug
```

### Save response

```jsonc
{"saved": true, "restarting": true | false, "unchanged": true /* only when nothing changed */, "settings": { /* GET shape */ }}
```

- A save that changes nothing is not written and never restarts (`unchanged: true`).
- A stored Tapo password is reused only when `plug.host` and `plug.email` both match the stored plug;
  changing either requires the password again.

- The change is written atomically to `config.json` (mode `0600`), preserving every
  key the API does not manage. All writers of `config.json` (fleet origins included)
  share one serialized write queue (`server/config-file.mjs`).
- `restarting: true` → after the response is flushed (~500 ms) the agent exits with
  code 0 and systemd (`Restart=always`) brings it back with the new config in about
  5 s. When not under systemd it returns `restarting: false` and the UI says
  "Restart Homebase to apply".
- Each save is audited with `action: "settings.save"`, `target: <section>`; never values.

### test-plug response

`{"ok": true, "model": "P110M", "name": "<device alias or null>"}` on success, or a
`400 bad_request` with a plain-language message ("Couldn't reach a plug at …",
"The Tapo email or password was not accepted", "Turn on Third-Party Compatibility in
the Tapo app"). At most one test at a time; at most 10 per minute (`429 rate_limited`).

### Validation

- `plug.host`: `^[A-Za-z0-9.-]{1,253}$` (same as `server/config.mjs`).
- `plug.email`: 3–254 chars containing `@`. `plug.password`: 1–256 chars.
- `tariff.pricePerKwh`: finite, `> 0` and `< 1e7` for `flat`. `currency`: ≤8 chars `[A-Za-z₫$€£¥ ]`.
  `vat`: `0 ≤ vat ≤ 1`. `householdKwh`: `0 ≤ n ≤ 100000`.
- Anything else → `400 bad_request` with a friendly message.

## Client flow after a save that restarts

Show "Applying… Homebase restarts in a few seconds", poll `GET /api/v1/identity`
every 1 s (max 30 s) until it answers again, then reload the page data. Never retry
the POST automatically.
