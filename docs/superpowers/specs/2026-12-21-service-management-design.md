# Service management on the Services page — design

Date: 2026-12-21 · Status: awaiting approval

## Intent

The owner just cleaned up their server by hand: dead units (`finance.service` pointing at a moved folder,
never-used `tour-dashboard*` units), stale `.bak` unit files, scattered service code. They want to do this kind
of housekeeping from Homebase instead of the terminal: turn a service on/off at boot, and get rid of services
they no longer use — safely and reversibly.

## Goals

- **Start at boot** switch per service (user and system scope).
- **Retire**: stop + disable a service and move its unit file(s) out of systemd's search path into a Retired
  list, from which it can be **restored** or **deleted permanently**.
- **Path missing** warning when a service's executable or working directory does not exist.
- Works for user units (`~/.config/systemd/user`) and custom system units (`/etc/systemd/system`).

## Non-goals

- Moving or archiving a service's code folder (chosen against: Python venvs break when moved; rare task).
- Creating or editing unit files; viewing logs (separate feature).
- Package, snap, symlinked or template (`@`) units — never shown, never touched.

## Anti-goals (failure even if it "works")

- Any action that can lock the owner out of Homebase (retiring/disabling `homebase.service` is refused).
- Anything irreversible in one click: retire is a move, permanent delete exists only inside the Retired list
  behind a second confirmation.
- Widening root access: system actions go through the existing fixed-purpose helper, validated argv, no shell,
  no new sudoers rules.

## Approaches considered

- **A — unit-level management in Homebase (chosen by the owner).** Boot switch, retire/restore/delete of
  unit files, path-missing warning, user + system scope.
- B — A plus moving the service's code folder to an archive. Rejected: relocating venvs breaks them
  (seen in the 2026-12-21 cleanup); high risk for a rare action.
- C — user units only. Rejected by the owner: wants system units too; cost is one helper update.

## Behaviour

**Boot switch.** `enable` / `disable` (no `--now`; running state is unchanged — Start/Stop stay separate).
For timer-driven oneshot jobs the switch acts on the triggering timer (`TriggeredBy`), and the card's
"Startup" reads from the timer's enablement. `homebase.service` shows the switch locked on.

**Retire.** Confirmation dialog naming what moves. Steps: `disable --now` the service and its timer; move the
`.service`, its `.timer` (if any, same directory) and its drop-in folder `<unit>.d/` into
`<retired-root>/<unit>-<yyyymmddThhmmss>/` with a `manifest.json` (scope, original paths, was-enabled,
timer name, retired-at); `daemon-reload`; `reset-failed` for the unit. The card disappears from the main list.

- User retired-root: `~/.local/state/homebase/retired-units/` (*my call*: Homebase is a released product, so it
  keeps its own state dir rather than the owner's `~/archive`).
- System retired-root: `/var/lib/homebase/retired-units/` (root-owned, written by the helper).

**Retired list.** Collapsed panel under "Apps & services": name, unit, scope, retired date, buttons
**Restore** and **Delete permanently**. Restore moves files back (refused if a unit of that name now exists),
`daemon-reload`, leaves the service **disabled and stopped** (*my call*: safest; owner flips the switch).
Delete removes that retired folder after a second, destructive-styled confirmation.

**Path missing.** From `systemctl show` `ExecStart` (first `path=`) and `WorkingDirectory`; if either is absent
on disk (ENOENT), show an amber "Program missing: <path>" / "Folder missing: <path>" line on the card and
suggest Retire. Permission errors are not reported as missing.

**Guards (server and helper both enforce).** Unit name regex as today; must be a regular file (not symlink)
directly in the scope's unit directory; refuse `homebase.service`, `server-night-sleep*`, `snap.*`,
`hiddenUnits`; retire/restore/delete targets validated against the manifest and retired-root (no `..`,
no symlinks). Every action is written to the activity log via the existing `record()`.

## Where it lands

- `server/actions.mjs` — extend `serviceAction` with `enable`, `disable`, `retire`; new `restoreService`,
  `deleteRetired` (user scope in-process, system scope via helper).
- `server/services.mjs` — inventory adds `bootTarget` (service or timer), `missing: {exec?, dir?}`;
  new `listRetired()` merged into the power state as `retired: [...]`.
- `server/index.mjs` — accept the new actions on `/api/action` (`kind: 'service'`) and
  `kind: 'retired'` with `restore` / `delete`; keep OpenAPI (`server/api-v1.mjs`) in sync.
- `system/homebase-power` — `service enable|disable|retire <unit>` and `service restore|purge <retired-id>`
  (all under the existing `service *` sudoers rule, so no sudoers change), and a
  capability marker the server can read from the installed helper to know whether the new verbs exist
  (old helper → system actions show "needs updated admin setup", as today).
- `src/PowerPanel.tsx` — boot switch, Retire button, missing-path warning, Retired panel.
- Tests: `tests/` node tests for guards, timer mapping, retire/restore round-trip on a temp unit dir;
  `tests/test_power.py` for helper validation.

## Left to the builder

Exact UI copy and layout within the existing card style; how the capability marker is encoded; the shape of
the manifest beyond the fields listed; test fixtures.
