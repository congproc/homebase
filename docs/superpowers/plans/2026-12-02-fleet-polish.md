# Fleet page UI polish — implementation brief

Repo: Homebase (Node ESM agent + React/Vite dashboard). `/fleet` is a separate phone-first Vite entry:
src/fleet/FleetPage.tsx, src/fleet/fleet.css, src/fleet/main.tsx, fleet.html, public/fleet.webmanifest,
src/fleet/state.mjs (+ state.d.mts) = logic. Dashboard look reference: app/homebase.css.
Goal: make the page glanceable, consistent with the dashboard, accessible and touch-correct.

## Hard constraints
- Do NOT change state.mjs semantics, polling (POLL_MS), TIMEOUT_MS, STALE_MS, thresholds (85/95),
  localStorage keys, or anything under server/. The ONLY state.mjs change allowed: CANT_REACH_HINT copy (item 7),
  updating its assertion in tests/fleet-state.test.mjs:48.
- No new dependencies. No icon library in the fleet bundle — inline SVG only. No webfonts.
- Keep registry order (no sorting by severity). Keep verify-before-save add flow, confirm-before-remove,
  last-known values greyed when dimmed, identity-changed hides readings, inputs >= 16px, 44px touch targets.
- No aria-live on cards (10 s polling would be noisy). Never use --text-3 (#73767e) for text.
- Must pass: `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`. Commit dist/ rebuild too
  (dist is committed in this repo). Commit message lines end with
  "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>".

## Items (implement all)

1. Edit mode. Hide Rename/Remove behind one header toggle.
   `const [editing, setEditing] = useState(false)`. Header: `<div className="header-actions">` holding, when
   `!local && machines.length > 0`, `<button className="text-button" aria-pressed={editing}>{editing ? 'Done' : 'Edit'}</button>`,
   then refresh. Cards get onRename/onRemove only while editing. Move rename/remove UI + its state into a
   `CardActions` component (state resets when edit mode ends). Identity-change row and "+ Add machine" stay always visible.
   Within CardActions use one `mode: 'idle' | 'rename' | 'remove'` so only one sub-flow shows at a time.

2. Metrics as hero numbers. Replace the one-line mono run with
   `<dl className={dimmed ? 'metrics dimmed' : 'metrics'}>` of three `<div><dt>CPU|Mem|Disk</dt><dd>{n}<small>%</small></dd></div>`;
   disk div gets `className={`disk-${level}`}` and a WarnIcon when level !== 'ok'; disk null → `<dd><span aria-label="unavailable">—</span></dd>`.
   CSS:
   .metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.5rem;margin:.75rem 0 0}
   .metrics>div{min-width:0}
   .metrics dt{font-size:.6875rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--text-2)}
   .metrics dd{display:flex;align-items:center;gap:.3rem;margin:.15rem 0 0;font-size:1.25rem;font-weight:600;letter-spacing:-.02em;line-height:1.2;font-variant-numeric:tabular-nums;white-space:nowrap}
   .metrics dd small{font-size:.8125rem;font-weight:500;color:var(--text-2);letter-spacing:0}
   .metrics .disk-warn dd{color:var(--amber)} .metrics .disk-critical dd{color:var(--red)}
   .metrics.dimmed dd{color:var(--text-2);font-weight:500} .metrics.dimmed :is(.disk-warn,.disk-critical) dd{color:var(--text-2)}
   Drop the old tinted disk pill.

3. Card severity + status pill.
   level: 'critical' if state cant-reach or not-authorized, or fresh+online with disk critical;
   'warn' if not-compatible, identity-changed, stale, or disk warn (fresh online); else 'ok'.
   `<article className="fleet-card" data-level={level}>`.
   .fleet-card[data-level="warn"]{border-color:rgba(229,187,123,.4)}
   .fleet-card[data-level="critical"]{border-color:rgba(239,143,125,.5)}
   Pill: .card-state{gap:6px;padding:3px 9px 3px 8px;border-radius:999px;font-size:11.5px;font-weight:500;line-height:1.25;white-space:nowrap;background:rgba(146,152,161,.1);color:#959aa1}
   [data-state="online"]{color:#bfe09a;background:rgba(166,216,117,.1)}
   cant-reach/not-authorized: color:#f0a796;background:var(--red-bg)
   not-compatible/identity-changed/stale: color:#eac48c;background:var(--amber-bg)
   .state-dot{width:5px;height:5px}
   Labels (Sentence case): Connecting, Online, Can't reach, No access, Not compatible, Identity changed, Stale.
   Remove "(HTTP n)" from the pill (it goes in the card note, item 7).

4. Old readings look old. New presentation-only module src/fleet/format.mjs (+ format.d.mts) exporting
   `ago(at, now)`: m = max(1, round((now-at)/60000)); m<60 → `${m} min ago`; m<1440 → `${round(m/60)} h ago`; else `${round(m/1440)} d ago`;
   `when(at, now, locale?)` → same calendar day: HH:MM (h23); otherwise month short + day + HH:MM (h23).
   Add tests in tests/fleet-format.test.mjs (pin ago boundaries: 59 min, 60 min→"1 h ago", 1439 min→"24 h ago", 1440→"1 d ago"; when same day vs previous day, use a fixed locale 'en-GB' or check it contains the time).
   Render `<p className="last-seen"><time dateTime={iso}>Last reading {ago} · {when}</time></p>`; add class `old` when now-at > 3_600_000: `.last-seen.old{color:var(--amber)}`.

5. Inline SVG icons (no glyphs). WarnIcon (triangle, stroke currentColor, 14px, role="img" aria-label "Warning: disk getting full" / "Critical: disk almost full") replaces ⚠.
   Refresh: lucide RefreshCw paths inline 18px replacing ⟳, aria-label "Refresh"; on tap add class `spin` for 800 ms:
   .spin{animation:spin .8s linear} @keyframes spin{to{transform:rotate(360deg)}}. Manual refresh also sets a visually-hidden
   `<span className="sr-only" aria-live="polite">` to "Refreshing" (never touched by the interval). Add .sr-only utility.
   Add a 14px chevron-right (aria-hidden, color var(--text-2)) at the end of .card-heading for cards that link (item 6).

6. Card link semantics (stretched link). The card body is no longer an <a>. Structure:
   `<article aria-labelledby=id><div className="card-body"><div className="card-heading"><h2 id=id><a className="card-link" href=…>{label}</a>{self && <span className="self-tag">This machine</span>}</h2>{pill}{chevron}</div>…metrics/notes…</div>{actions}</article>`.
   .card-body{position:relative;padding:1rem;border-radius:inherit}
   .card-link{color:inherit;text-decoration:none} .card-link::after{content:'';position:absolute;inset:0;border-radius:inherit}
   Notes/buttons inside card-body that must stay clickable/selectable get `position:relative;z-index:1`.
   identity-changed: render label as plain text (no link, no stretched overlay, no chevron) — don't navigate to an unverified host.
   .card-body:not(:last-child){border-bottom-left-radius:0;border-bottom-right-radius:0}
   .card-body:active{background:var(--surface-2)}; hover rule inside @media (hover:hover).
   .self-tag{margin-left:.4rem;font-size:.6875rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--text-2)}
   Visible focus ring on .card-link:focus-visible::after (outline 2px solid var(--lime); outline-offset:-2px).

7. Actionable copy (card notes `<p className="card-note">`):
   - not-authorized: "Your Tailscale login has no role on this machine. Add it to access.roles in its config."
   - not-compatible + status 404: "This machine's Homebase is too old for the fleet page. Update it to 2.1 or later."
   - not-compatible other: `It answered with HTTP ${status}. Open its dashboard to check it.`
   - identity-changed: `<p>A different Homebase now answers at this address (host ID <code>old8</code> → <code>new8</code>). Trust it only if you reinstalled or replaced this machine.</p>` + button "Trust the new one". `.identity-change p{flex:1 1 14rem;line-height:1.45}`
   - CANT_REACH_HINT (state.mjs + test) → "Check it's on, running Homebase 2.1 or later, and lists this page in access.allowedOrigins."

8. Header summary under the h1: `<p className="fleet-summary" aria-live="polite">`. Cards report level (or 'pending' while connecting) up via `onLevel(key, level)` in a useEffect on [level]; FleetPage keeps a Record. Text: any pending → "Checking N machines…"; none attention → lime 6px dot + "All N machines OK" (N=1 → "1 machine OK"); else "K of N need attention" (K=1 → "needs attention") coloured amber, red if any critical. Count includes the own machine. Only announce when the text changes.
   .fleet-summary{margin:.25rem 0 0;font-size:.8125rem;color:var(--text-2);display:flex;align-items:center;gap:6px}; header align-items:flex-start.

9. Add-machine form.
   Address input: autoFocus, inputMode="url", enterKeyHint="go", autoCapitalize="none", autoCorrect="off", spellCheck={false},
   aria-describedby="fleet-address-help fleet-address-status", aria-invalid when error/failure.
   Help: `<p id="fleet-address-help" className="field-help">The address you open its dashboard at, e.g. nas.tail1234.ts.net:8443</p>` (.field-help{font-size:.8rem;color:var(--text-2)}).
   Status wrapper id="fleet-address-status" (aria-live polite, as today).
   Verified: `<p className="verified"><CheckIcon/> Found <strong>{name}</strong> · host ID <code>{id8}</code></p>` (.verified{color:#bfe09a;display:flex;gap:.4rem;align-items:center}); Save button label `Add {name}`.
   Can't reach: `<p className="form-error">Can't reach {address}.</p>` then `<p>On that machine, add this page's origin to config.json, then restart Homebase:</p>` and
   `<div className="origin-entry"><code>{snippet}</code><button type="button" className="text-button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button></div>` (copied resets after 1.5 s; navigator.clipboard?.writeText).
   .origin-entry{display:flex;align-items:flex-start;gap:.5rem;padding:.6rem .75rem;border:1px solid var(--line);border-radius:8px;background:var(--bg)} .origin-entry code{flex:1;min-width:0;font-size:.8rem;line-height:1.5;overflow-wrap:anywhere}
   Other failures: "No access: …" / "Not compatible (HTTP n): …" using the item-7 sentences.
   Invalid address copy: "Enter just the address, like nas.tail1234.ts.net:8443 (no http://, no path)."
   Escape cancels the form.

10. Rename / remove flows (inside CardActions).
    Rename: input autoFocus, enterKeyHint="done", maxLength={64}, placeholder={address-derived default name}, Escape cancels; Save = `button primary`.
    Remove confirmation: `<div className="remove-confirmation" role="group" aria-label={`Remove ${label}?`}><p>Remove {label} from this list?</p><div className="form-actions"><button className="text-button" autoFocus>Cancel</button><button className="button destructive">Remove</button></div></div>`.
    .remove-confirmation{flex:1 1 100%;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem;padding:.25rem .25rem .25rem .5rem}
    .remove-confirmation p{flex:1 1 10rem;color:var(--text-2)}
    .button.destructive{background:#b5523f;color:#fff;border-color:transparent} (hover #c85e49 inside @media(hover:hover))

11. Focus management. After Remove → focus next card's link, else "+ Add machine". After rename Save/Cancel → that card's Rename button (ref). After add form closes → "+ Add machine". After adding → scrollIntoView({block:'nearest'}) on the new card. After remove Cancel → Remove button.

12. Touch + motion + base CSS.
    html{color-scheme:dark;background:var(--bg)}; body{font-size:.875rem} (not 14px).
    button,a{-webkit-tap-highlight-color:transparent;touch-action:manipulation}
    Wrap every :hover rule in @media (hover:hover). .button:active:not(:disabled){transform:scale(.97)}
    @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
    ::selection{background:rgba(209,238,151,.25)}; h1,h2 font-weight:600; line-height 1.25 (h2 1.3).
    .button.primary hover → background #def6ae; box-shadow 0 4px 14px -6px rgba(209,238,151,.45) (match app/homebase.css).
    Inputs: border:1px solid #64676f; input::placeholder{color:#81848c;opacity:1}.
    .card-heading{display:flex;flex-wrap:wrap;align-items:flex-start;gap:.25rem .75rem} h2 flex:1 1 auto;min-width:0; overflow-wrap:anywhere. .card-state margin-top .1rem.
    .button.refresh{min-width:44px;width:auto}.
    Safe area: .fleet padding: calc(1.25rem + env(safe-area-inset-top)) calc(1rem + env(safe-area-inset-right)) calc(1.5rem + env(safe-area-inset-bottom)) calc(1rem + env(safe-area-inset-left)).

13. First run: when `!local && machines.length === 0 && !adding`, above "+ Add machine":
    `<p className="local-note">Add your other machines by their tailnet address. Each one needs this page's origin, <code>{location.origin}</code>, in its access.allowedOrigins.</p>`

14. Desktop grid: @media (min-width:60rem){.fleet{max-width:62rem}.cards{grid-template-columns:repeat(auto-fill,minmax(18rem,1fr));align-items:start}}. Tablet stays one column.

15. Dashboard topbar Fleet button (app/homebase.css only; markup in app/page.tsx may add `title="All your machines"`):
    in @media (max-width:640px) `.topbar-right{gap:8px !important}`; in @media (pointer:coarse) `.topbar .button.small{min-height:40px;padding:0 12px}`.
    Check the existing rule ordering/specificity so this actually applies.

16. PWA: fleet.html `apple-mobile-web-app-title` → "Fleet", add `<meta name="apple-mobile-web-app-capable" content="yes"/>` (keep mobile-web-app-capable if present); webmanifest short_name → "Fleet".

## Out of scope
Sticky header, pull-to-refresh, sorting, uptime display, webfonts, lucide in fleet bundle, server changes.
