# Service Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Start-at-boot switch, Retire / Restore / Delete-permanently, and a path-missing warning for user and system services on the Homebase Services page.

**Architecture:** User-scope unit-file moves live in a new pure module `server/unit-retire.mjs` (directories and `systemctl` injected, so it is testable on temp dirs). System scope mirrors the same operations inside the root helper `system/homebase-power` under the existing `service *` sudoers rule. `services.mjs` adds boot target, missing paths, retired list and a capability flag; `actions.mjs` routes actions by scope; `PowerPanel.tsx` renders it.

**Tech Stack:** Node ≥ 22 ESM (no runtime deps), `node --test`; Python 3 stdlib helper, `unittest`; React + TypeScript (Vite).

**Spec:** `docs/superpowers/specs/2026-12-21-service-management-design.md`

## Global Constraints

- No new npm runtime dependencies; no shell — `execFile` with argument arrays only.
- No sudoers change: system verbs are `homebase-power service <verb> <arg>` only.
- Unit name regex `^[A-Za-z0-9][A-Za-z0-9_.-]*\.service$` (no leading `-`, no `@`); target must be a regular file, not a symlink, directly in the scope's unit dir.
- Refused units: `homebase.service`, `server-night-sleep*`, `snap.*`, anything matching `config.hiddenUnits`.
- Retired id: `<unit>-<YYYYMMDDTHHMMSS>`, regex `^[A-Za-z0-9][A-Za-z0-9_.-]*\.service-\d{8}T\d{6}$`.
- Retired roots: user `~/.local/state/homebase/retired-units/`, system `/var/lib/homebase/retired-units/`.
- Manifest file `manifest.json`: `{scope, unit, timer: string|null, dropIn: boolean, wasEnabled: boolean, retiredAt: ISO string}`.
- Restore leaves the unit disabled and stopped; refuses if `<unit>` or its timer already exists in the unit dir.
- Boot switch never starts/stops; for oneshot units with a `TriggeredBy` timer it acts on the timer.
- Capability marker line in the helper: `SERVICE_MANAGEMENT = 1`.
- Every action calls `record()` (activity log).

## Review Focus

- Retire of a unit whose timer is enabled but service is `static` → both disabled, both moved, timer stopped. (Task 1 test `retires timer with service`.)
- Retire when the unit has a drop-in dir containing a `.bak` file → whole `<unit>.d/` moved and restored intact. (Task 1 `moves and restores drop-in dir`.)
- Restore while a same-named unit was created after retiring → refused, nothing moved. (Task 1 + Task 2 `restore refuses collision`.)
- Crafted retired id (`../x`, symlink folder, id not matching regex) → refused before any fs call. (Task 1 + Task 2 `rejects bad retired ids`.)
- Old helper installed (no marker) → system services show "needs updated admin setup" for boot/retire, Start/Stop still work. (Task 3 `serviceManage false without marker`.)

---

### Task 1: User-scope retire core

**Files:**
- Create: `server/unit-retire.mjs`
- Test: `tests/unit-retire.test.mjs`

**Interfaces:**
- Produces:
  - `RETIRED_ID: RegExp`, `UNIT_NAME: RegExp`
  - `async retireUnit({unitDir, retiredRoot, unit, timer, wasEnabled, systemctl, now = new Date()}) -> {id: string}` — `systemctl(args: string[]) -> Promise<{ok, error?}>` is called with `['disable', '--now', unit]` (and the timer), then files move, then `['daemon-reload']`, `['reset-failed', unit]` (failure of reset-failed ignored).
  - `async restoreUnit({unitDir, retiredRoot, id, systemctl}) -> {unit: string}`
  - `async purgeRetired({retiredRoot, id}) -> void`
  - `async listRetired({retiredRoot, scope}) -> Array<{id, scope, unit, timer, retiredAt, wasEnabled}>` — skips folders without a valid manifest; newest first.

- [ ] **Step 1: Write failing tests** (temp dirs via `fs.mkdtemp`, fake `systemctl` recording calls)
  - `retires service only`: unit file gone from unitDir, present in `retiredRoot/<id>/`, manifest fields match, calls `[['disable','--now','a.service'],['daemon-reload'],['reset-failed','a.service']]`.
  - `retires timer with service`: `a.timer` moved too, disable called for both.
  - `moves and restores drop-in dir`: `a.service.d/x.conf` and `x.conf.bak` round-trip byte-identical.
  - `restore refuses collision`: recreate `a.service` then restore → throws `/already exists/`, retired folder untouched.
  - `rejects bad retired ids`: `'../x'`, `'a.service'`, `'a.service-2026'`, symlinked folder → throw before any move.
  - `refuses symlink unit`, `refuses missing unit`.
  - `failed disable aborts`: systemctl returns `{ok:false,error:'boom'}` → throws `boom`, no file moved.
  - `purge removes folder`, `list skips folders without manifest`.
- [ ] **Step 2:** `node --test tests/unit-retire.test.mjs` → FAIL (module missing).
- [ ] **Step 3:** Implement. Use `rename` (same filesystem); create `retiredRoot` with mode `0o700`; write manifest before moving files, delete folder if a move fails partway after moving back what moved.
- [ ] **Step 4:** `node --test tests/unit-retire.test.mjs` → PASS.
- [ ] **Step 5:** Commit `feat(services): retire/restore core for user units`.

### Task 2: Root helper verbs (system scope)

**Files:**
- Modify: `system/homebase-power` (constants near line 14, `control_service` ~149, `main` ~319)
- Test: `tests/test_power.py` (new `ServiceManagementTest` class)

**Interfaces:**
- Produces CLI (all via `main`): `service enable <unit>`, `service disable <unit>`, `service retire <unit>`, `service restore <id>`, `service purge <id>`; `service retired -` prints JSON list (same shape as Task 1 `listRetired`, `scope:'system'`). Constant `RETIRED = pathlib.Path('/var/lib/homebase/retired-units')`; marker `SERVICE_MANAGEMENT = 1`.
- `enable/disable` on a oneshot with a timer: helper resolves `TriggeredBy` itself via `systemctl show -p TriggeredBy --value` and acts on the `.timer` if it's a regular file in `SYSTEM_UNITS`.
- Same guards as `control_service` (name regex, regular file, refused prefixes) plus `homebase*`; root required.

- [ ] **Step 1:** Write failing tests mirroring Task 1 names (`test_retire_moves_service_timer_and_dropin`, `test_restore_refuses_collision`, `test_rejects_bad_retired_ids`, `test_enable_targets_timer_for_oneshot`, `test_requires_root_for_new_verbs`, `test_marker_present`), patching `SYSTEM_UNITS`, `RETIRED`, `subprocess.run`, `os.geteuid`.
- [ ] **Step 2:** `python3 -B -m unittest tests.test_power -v` → new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same command → PASS (all old tests still pass).
- [ ] **Step 5:** Commit `feat(helper): system service enable/disable/retire/restore/purge`.

### Task 3: Server wiring

**Files:**
- Modify: `server/services.mjs` (inventory ~line 39–75, power state ~95)
- Modify: `server/actions.mjs` (`serviceAction`)
- Modify: `server/index.mjs:253-266` (`handlePost`)
- Test: `tests/service-manage.test.mjs`

**Interfaces:**
- Consumes: Task 1 functions; Task 2 CLI.
- Produces on each service: `bootTarget: string` (unit or timer), `bootEnabled` (from bootTarget's `UnitFileState`), `missing?: {exec?: string, dir?: string}`, `manageable: boolean`.
- Power state adds `retired: RetiredUnit[]` (user + system) and `serviceManage: boolean` (helper file contains `/^SERVICE_MANAGEMENT = 1$/m` and `serviceControl`).
- Exports for tests: `parseExecPath(execStartProp: string) -> string | null` (first `path=` value), `manageRefusal(service, action, cfg) -> string | null`.
- `serviceAction(id, action)` accepts `enable|disable|retire` additionally; new `retiredAction(id, scope, action: 'restore'|'purge')`.
- `/api/action`: `kind: 'service'` with new actions; `kind: 'retired'` with `{id, scope, action}`; both `record()` then `getPowerState(true)`.

- [ ] **Step 1:** Failing tests: `parseExecPath` on `{ path=/a/b ; argv[]=/a/b x ; ... }` → `/a/b`, empty → null; `manageRefusal` refuses homebase/snap/hidden/manual, refuses system when `serviceManage` false with message containing `admin setup`; `serviceManage false without marker` (read helper from a temp path via injectable `helperPath`).
- [ ] **Step 2:** `node --test tests/service-manage.test.mjs` → FAIL.
- [ ] **Step 3:** Implement. Add `ExecStart`, `WorkingDirectory` to `PROPS`; for timers call `systemctl show <timer> -p UnitFileState`. Missing check: `access()` with ENOENT only. User retire uses Task 1 with `unitDir = ~/.config/systemd/user`; system uses `sudo -n <powerHelper> service <verb> <arg>` (45 s timeout, same error mapping as today).
- [ ] **Step 4:** `npm test` → all PASS.
- [ ] **Step 5:** Commit `feat(services): boot switch, retire and missing-path in inventory and API`.

### Task 4: Services page UI

**Files:**
- Modify: `src/PowerPanel.tsx` (types line 10–11, `control` ~90, card ~135–160)

**Interfaces:**
- Consumes Task 3 fields and endpoints.

- [ ] **Step 1:** Extend `HostedService` (`bootTarget`, `missing`, `manageable`) and `Power` (`retired`, `serviceManage`); add `RetiredUnit` type.
- [ ] **Step 2:** Card: replace the "Startup" metric value with a `Switch` "Start at boot" (locked for homebase/manual/unmanageable; for jobs label "Schedule on"); amber missing-path line with `AlertTriangle`; `Retire` text button in `service-controls` with `ask()` confirm (destructive) naming the unit, timer and drop-in that move.
- [ ] **Step 3:** "Retired services" collapsible `Panel` below the list (hidden when empty): name, unit, scope, retired date, `Restore` and `Delete permanently` (second `ask()`, destructive, body "This can't be undone.").
- [ ] **Step 4:** `npm run typecheck && npm run lint && npm run build` → no errors.
- [ ] **Step 5:** Commit `feat(ui): start-at-boot switch, retire and retired list on Services`.

### Task 5: End-to-end check on this machine

- [ ] **Step 1:** Create a scratch user unit `hb-test.service` (`ExecStart=/bin/sleep 600`, `[Install] WantedBy=default.target`) + `hb-test.service.d/x.conf`; `systemctl --user daemon-reload`.
- [ ] **Step 2:** Through the running dev server API: enable → `is-enabled` = enabled; disable; retire → file in retired root, gone from `list-unit-files`; restore → back, disabled; retire again; purge → folder gone.
- [ ] **Step 3:** Point a scratch unit at `/nonexistent/bin` → card shows missing warning.
- [ ] **Step 4:** Remove scratch units; `npm test` full suite green.
