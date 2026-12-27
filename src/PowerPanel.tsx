import {useCallback, useEffect, useId, useRef, useState} from 'react';
import {AlertTriangle, ArrowUpRight, Check, ChevronDown, Clock, Copy, Globe, Monitor, MonitorOff, Moon, Play, Power as PowerIcon, RefreshCw, RotateCcw, ShieldCheck, Sun, Trash2} from 'lucide-react';
import {toast} from 'sonner';
import {Switch, useConfirm} from './components/ui';
import {PowerSetupNotice} from './components/PowerSetup';
import {Empty, Panel, Pill, Skeleton} from './components/panels';
import {SleepNowButton} from './HostPanels';
import {apiPost, copyText, getCached, setCached, usePolled} from './lib/format';

type Config = {enabled: boolean; sleepTime: string; wakeTime: string; blockSsh: boolean; blockTmux: boolean; services: Record<string, boolean>};
type TailscaleRoute = {url: string; port: number | null; public?: boolean};
type HostedService = {id: string; remoteUrl?: string; tailnetUrl?: string; tailnetKind?: 'serve' | 'funnel' | 'direct' | 'configured'; unit: string; name: string; description: string; scope: string; state: string; subState: string; pid: number | null; memory: number | null; cpuSeconds: number | null; startedAt: string | null; bootEnabled: boolean; restart: string; type: string; preventSleep: boolean; blockingNow: boolean; url?: string; port?: number; ports?: number[]; localOnly?: boolean; manual?: boolean; error?: string; responding?: boolean; endpointStatus?: number; bootTarget?: string; manageable?: boolean; missing?: {exec?: string; dir?: string}; job?: {timer: string | null; next: string | null; lastStart: string | null; lastExit: string | null; result: string | null; exitStatus: number}};
type RetiredUnit = {id: string; scope: 'user' | 'system'; unit: string; timer: string | null; retiredAt: string; wasEnabled: boolean};
type Power = {setupCommand: string; installed: boolean; serviceControl?: boolean; serviceManage?: boolean; retired?: RetiredUnit[]; tailnetHost?: string | null; tailscaleRoutes?: TailscaleRoute[]; config: Config; configError?: string; timezone: string; timerState: string; nextAttempt: string | null; lastAttempt: string | null; lastOutcome: string; lastReasons: string[]; services: HostedService[]; error?: string};
type Desktop = {installed: boolean; manager: string | null; running: boolean; state: string; bootDefault: string; bootsToDesktop: boolean; sessions: {user: string; type: string; active: boolean}[]; memory: number | null; control: boolean; setupCommand: string};

const fmtMin = (m: number) => m < 1 ? '<1m' : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
const duration = (d: string | null) => { if (!d) return '—'; const t = Date.parse(d); return Number.isFinite(t) ? fmtMin(Math.max(0, Math.floor((Date.now() - t) / 60000))) : d; };
const rel = (iso: string | null) => { if (!iso) return '—'; const diff = Date.parse(iso) - Date.now(); const txt = fmtMin(Math.round(Math.abs(diff) / 60000)); return diff > 0 ? `in ${txt}` : `${txt} ago`; };
const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return (h || 0) * 60 + (m || 0); };
const sleepLength = (from: string, to: string) => { const m = (toMin(to) - toMin(from) + 1440) % 1440 || 1440; return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`; };
const mb = (b: number) => b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`;

function DayTimeline({sleep, wake, enabled, timezone}: {sleep: string; wake: string; enabled: boolean; timezone: string}) {
  const s = toMin(sleep) / 14.4, w = toMin(wake) / 14.4, segs = s <= w ? [[s, w - s]] : [[s, 100 - s], [0, w]];
  let nowPct = 0;
  try { const p = new Intl.DateTimeFormat('en-GB', {hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timezone}).format(new Date()).split(':').map(Number); nowPct = ((p[0] % 24) * 60 + p[1]) / 14.4; }
  catch { nowPct = (new Date().getHours() * 60 + new Date().getMinutes()) / 14.4; }
  return <div className={`day-timeline ${enabled ? '' : 'disabled'}`} aria-label={`Sleeps ${sleep} to ${wake}`}>
    <div className="day-bar">{segs.map(([left, width], i) => <span key={i} className="day-sleep" style={{left: `${left}%`, width: `${width}%`}} />)}<span className="day-now" style={{left: `${nowPct}%`}}><em>now</em></span></div>
    <div className="day-hours">{[0, 6, 12, 18, 24].map(h => <span key={h}>{String(h).padStart(2, '0')}:00</span>)}</div>
  </div>;
}

function DesktopPanel({token}: {token?: string}) {
  const [d, setD, refresh] = usePolled<Desktop>('/api/desktop', 15000);
  const [busy, setBusy] = useState(false), ask = useConfirm();
  if (!d?.installed) return null;
  const switchTo = async (action: 'on' | 'off') => {
    if (!token) return;
    if (action === 'off') {
      const people = d.sessions.map(s => s.user);
      if (!(await ask({title: 'Turn off the desktop?', confirm: 'Turn off desktop', destructive: true, body: <><p>{people.length ? <>Desktop sessions on the server ({[...new Set(people)].join(', ')}) are signed out, and <strong>unsaved work in desktop apps is lost</strong>.</> : 'The login screen is stopped.'}</p>
        <p>SSH, Tailscale, Homebase, tmux sessions and your hosted services keep running. The server boots without the desktop from now on, until you turn it back on here.</p></>}))) return;
    }
    setBusy(true);
    try {
      const res = await apiPost<{output?: string; desktop?: Desktop}>('/api/action', token, {kind: 'desktop', action});
      if (res.desktop) setD(res.desktop); toast.success(res.output || `Desktop turned ${action}`);
      [3000, 10000].forEach(ms => setTimeout(refresh, ms));
    } catch (e) { toast.error((e as Error).message, {duration: 10000}); } finally { setBusy(false); }
  };
  return <Panel title="Screen desktop" sub="Turn off the screen desktop if you only use this computer as a server — saves memory and power" action={<Pill on={d.running}>{d.running ? 'On' : d.state === 'inactive' ? 'Off' : d.state}</Pill>}>
    <div className="setting-row"><div>
      <label style={{display: 'inline-flex', alignItems: 'center', gap: 6}}>{d.running ? <><Monitor size={14} /> Desktop is running</> : <><MonitorOff size={14} /> Desktop is off</>}</label>
      <p>{d.running ? <>{d.sessions.length ? `${d.sessions.length} desktop session${d.sessions.length === 1 ? '' : 's'} (${d.sessions.map(s => `${s.user}, ${s.type}`).join('; ')})` : 'Login screen only, nobody signed in'}{d.memory ? <> · using about <strong>{mb(d.memory)}</strong> of memory</> : null}.</>
        : 'Only the text console is available on the server’s screen. Manage it over SSH or from here.'}{' '}
        {d.bootsToDesktop ? 'Starts at boot.' : 'Does not start at boot.'}{d.running !== d.bootsToDesktop && ' The boot setting differs from what is running now; pressing the button sets both.'}</p>
    </div>
      {d.running ? <button className="button danger-outline" disabled={!token || busy || !d.control} onClick={() => switchTo('off')}><MonitorOff size={14} className={busy ? 'spin' : ''} /> {busy ? 'Turning off…' : 'Turn off'}</button>
        : <button className="button primary" disabled={!token || busy || !d.control} onClick={() => switchTo('on')}>{busy ? <RefreshCw size={14} className="spin" /> : <Monitor size={14} />} {busy ? 'Starting…' : 'Turn on'}</button>}</div>
    {!d.control && <PowerSetupNotice
      token={token}
      title="Enable desktop controls"
      text="Confirm your password once to let Homebase turn the screen desktop on or off."
      command={d.setupCommand}
      onDone={() => { void refresh(); }}
    />}
  </Panel>;
}

export default function PowerPanel({mode, token, refreshTick = 0, hostname, user}: {mode: 'services' | 'settings'; token?: string; refreshTick?: number; hostname?: string; user?: string}) {
  const cachedPower = getCached<Power>('/api/power');
  const [power, setPower] = useState<Power | null>(cachedPower), [draft, setDraft] = useState<Config | null>(() => cachedPower ? structuredClone(cachedPower.config) : null);
  const [error, setError] = useState(''), [saving, setSaving] = useState(false), [pending, setPending] = useState<string | null>(null);
  const ask = useConfirm(), [openId, setOpenId] = useState<string | null>(null), uid = useId();
  const refresh = useCallback(async () => {
    try { const r = await fetch('/api/power'); if (!r.ok) throw Error('Unable to read sleep settings'); const v = setCached('/api/power', await r.json() as Power); setPower(v); setDraft(old => old ?? structuredClone(v.config)); setError(''); }
    catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => {
    const f = setTimeout(refresh, 0), id = setInterval(() => { if (!document.hidden) refresh(); }, 15000);
    const onVis = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearTimeout(f); clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [refresh]);
  const seenTick = useRef(refreshTick);
  useEffect(() => { if (refreshTick !== seenTick.current) { seenTick.current = refreshTick; void refresh(); } }, [refreshTick, refresh]);

  const save = async (cfg: Config) => {
    if (!token) return; setSaving(true);
    try { const v = setCached('/api/power', await apiPost<Power>('/api/power', token, cfg)); setPower(v); setDraft(structuredClone(v.config)); toast.success('Sleep policy saved'); setError(''); }
    catch (e) { toast.error((e as Error).message); } finally { setSaving(false); }
  };
  const control = async (s: HostedService, action: 'start' | 'stop' | 'restart') => {
    if (!token) return;
    if (action !== 'start' && !(await ask({title: `${action === 'stop' ? 'Stop' : 'Restart'} ${s.name}?`, confirm: action === 'stop' ? 'Stop service' : 'Restart service', destructive: action === 'stop',
      body: s.id === 'user:homebase.service' ? 'The dashboard will disconnect for a few seconds and reconnect automatically.'
        : `${s.unit} will be ${action === 'stop' ? 'stopped' : 'restarted'}. Anyone using it will be disconnected${action === 'stop' ? ' until you start it again' : ' briefly'}.${action === 'stop' && s.bootEnabled ? ' It will still start again at the next boot.' : ''}`}))) return;
    setPending(`${s.id}:${action}`);
    try {
      const r = await apiPost<{output?: string}>('/api/action', token, {kind: 'service', id: s.id, action});
      toast.success(r.output || `${s.name}: ${action} requested`); await refresh();
      if (s.job) [3000, 8000, 20000].forEach(ms => setTimeout(refresh, ms));
    } catch (e) { toast.error((e as Error).message, {duration: 10000}); } finally { setPending(null); }
  };
  const post = async (key: string, body: Record<string, unknown>, fallback: string) => {
    if (!token) return;
    setPending(key);
    try { const r = await apiPost<{output?: string}>('/api/action', token, body); toast.success(r.output || fallback); await refresh(); }
    catch (e) { toast.error((e as Error).message, {duration: 10000}); } finally { setPending(null); }
  };
  const setBoot = (s: HostedService, on: boolean) => post(`${s.id}:boot`, {kind: 'service', id: s.id, action: on ? 'enable' : 'disable'}, `${s.name}: updated`);
  const retire = async (s: HostedService) => {
    const timer = s.bootTarget && s.bootTarget !== s.unit ? s.bootTarget : s.job?.timer;
    if (!(await ask({title: `Retire ${s.name}?`, confirm: 'Retire service', destructive: true,
      body: `${s.unit}${timer ? ` and ${timer}` : ''} will be stopped, turned off at boot, and moved to Retired services with any override files. Nothing is deleted — you can restore it later.`}))) return;
    await post(`${s.id}:retire`, {kind: 'service', id: s.id, action: 'retire'}, `${s.name}: retired`);
  };
  const retiredDo = async (r: RetiredUnit, action: 'restore' | 'purge') => {
    if (action === 'purge' && !(await ask({title: `Delete ${r.unit} permanently?`, confirm: 'Delete permanently', destructive: true, body: `The retired files for ${r.unit}${r.timer ? ` and ${r.timer}` : ''} will be removed. This can't be undone.`}))) return;
    await post(r.id, {kind: 'retired', id: r.id, scope: r.scope, action}, action === 'restore' ? 'Service restored' : 'Deleted');
  };
  const disabled = saving || !token || !power?.installed;
  if (!power) return error ? <div className="error-banner">{error}</div> : <div className="power-view"><div className="power-summary">{[0, 1, 2].map(i => <div key={i}><Skeleton h={44} /></div>)}</div><Skeleton h={260} /></div>;
  const host = window.location.hostname;
  const onTailnet = host.endsWith('.ts.net');
  const isLoopbackHost = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  const localServiceUrl = (s: HostedService) => {
    if (!s.url) return undefined;
    if (!isLoopbackHost && !onTailnet && !s.localOnly && s.port) return `http://${host}:${s.port}`;
    return s.url;
  };
  const tailnetServiceUrl = (s: HostedService) => {
    if (s.tailnetUrl) return s.tailnetUrl;
    if (onTailnet) {
      if (s.id === 'user:homebase.service') return window.location.origin;
      if (s.remoteUrl) return s.remoteUrl.replaceAll('{hostname}', host);
      if (s.port && s.localOnly === false) return `http://${host}:${s.port}`;
    }
    return undefined;
  };
  const shortTailnetLabel = (href: string, kind?: HostedService['tailnetKind']) => {
    const prefix = kind === 'funnel' ? 'Funnel' : 'Tailnet';
    try {
      const u = new URL(href);
      if (u.pathname && u.pathname !== '/') return `${prefix} ${u.pathname}`;
      if (u.port) return `${prefix} :${u.port}`;
    } catch { /* fallback */ }
    return prefix;
  };
  const tailnetKindLabel = (kind?: HostedService['tailnetKind']) => kind ? ({serve: 'Tailscale Serve', funnel: 'Tailscale Funnel', direct: 'Direct on tailnet', configured: 'Configured'}[kind] ?? null) : null;
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(power.config);
  const isUp = (s: HostedService) => ['active', 'activating', 'reloading'].includes(s.state);
  const isStopped = (s: HostedService) => s.state === 'inactive' || s.state === 'failed';
  const active = power.services.filter(isUp), blocking = power.services.filter(s => s.blockingNow);
  const notice = (title: string, text: string) => <PowerSetupNotice token={token} title={title} text={text} command={power.setupCommand} onDone={() => { void refresh(); }} />;

  return <div className="power-view">
    {error && <div role="alert" className="error-banner">{error}</div>}
    {power.configError && <div className="error-banner">{power.configError}</div>}
    {!power.installed && notice('One-time administrator setup', 'Monitoring is live. Confirm your password once to let Homebase save sleep settings.')}
    {mode === 'services' && power.installed && !power.serviceControl && power.services.some(s => s.scope === 'system') &&
      notice('Enable start/stop for system services', 'User apps can be controlled now. Confirm your password once to also allow start, stop and restart for system services such as Ollama.')}
    {mode === 'services' ? <>
      <div className="power-summary">
        <div><span className="summary-icon"><Globe size={17} /></span><div><strong>{active.length}<small> / {power.services.length}</small></strong><span>running</span></div></div>
        <div><span className={`summary-icon ${blocking.length ? 'amber' : ''}`}><ShieldCheck size={17} /></span><div><strong>{blocking.length}</strong><span>{blocking.length ? `keeping awake: ${blocking.map(s => s.name).join(', ')}` : 'keeping server awake'}</span></div></div>
        <div><span className="summary-icon violet"><Moon size={17} /></span><div><strong>{power.config.enabled ? power.config.sleepTime : 'Off'}</strong><span>nightly sleep</span></div></div>
      </div>
      {!power.services.length ? <Panel title="Services"><Empty icon={Globe} title="No custom services found" /></Panel> : (() => {
        const busy = (s: HostedService, what: string) => pending === `${s.id}:${what}`;
        const locked = (s: HostedService) => !token || !!pending || (s.scope === 'system' && !power.serviceControl);
        const tone = (s: HostedService) => s.missing || s.state === 'failed' || (s.job?.result && s.job.result !== 'success' && !isUp(s)) ? 'bad' : isUp(s) ? 'up' : 'idle';
        const fact = (s: HostedService) => {
          if (s.missing) return s.missing.exec ? 'Program missing' : 'Folder missing';
          if (s.job) {
            if (isUp(s)) return 'Running now';
            const last = s.job.lastExit ? (s.job.result === 'success' ? 'last run OK' : 'last run failed') : null;
            return [s.job.timer && !s.bootEnabled ? 'Schedule off' : s.job.next ? `Next run ${rel(s.job.next)}` : 'Runs on demand', last].filter(Boolean).join(' · ');
          }
          if (s.state === 'failed') return 'Failed';
          if (s.state === 'activating') return 'Starting…';
          if (s.state === 'reloading') return 'Reloading…';
          if (s.state === 'deactivating') return 'Stopping…';
          if (!isUp(s)) return 'Stopped';
          return ['Running', duration(s.startedAt), s.memory === null ? null : mb(s.memory), s.responding === false ? 'not responding' : null, s.blockingNow ? 'keeping awake' : null].filter(Boolean).join(' · ');
        };
        const bootLabel = (s: HostedService) => !s.job ? 'Start at boot' : s.bootTarget && s.bootTarget !== s.unit ? 'Run on schedule' : 'Run at boot';
        const bootHint = (s: HostedService) => s.manageable ? null : s.unit.startsWith('homebase') || s.manual ? 'Homebase always starts at boot.' : s.scope === 'system' && !power.serviceManage ? 'Needs the updated admin setup.' : 'Managed outside Homebase.';
        const row = (s: HostedService) => {
          const up = isUp(s), localHref = localServiceUrl(s), tailnetHref = tailnetServiceUrl(s), open = openId === s.id, det = `${uid}-${s.id}`, self = s.id === 'user:homebase.service';
          const reachable = s.state === 'active' && s.responding !== false;
          const actions = <div className="svc-links">
            {reachable ? <>
              {onTailnet ? <>
                {s.port && <span className="svc-port-tag mono" title={localHref || `Host port ${s.port}`}>:{s.port}</span>}
                {tailnetHref && <a href={tailnetHref} target="_blank" rel="noreferrer" className="button small svc-link tailnet" title={tailnetHref} aria-label={`Open ${s.name} on Tailnet (${tailnetHref})`}><Globe size={12} /><span>{shortTailnetLabel(tailnetHref, s.tailnetKind)}</span><ArrowUpRight size={12} /></a>}
              </> : <>
                {localHref ? <a href={localHref} target="_blank" rel="noreferrer" className="button small svc-link" title={localHref} aria-label={`Open ${s.name} (${localHref})`}><span className="mono">{s.port ? `:${s.port}` : 'Open'}</span><ArrowUpRight size={12} /></a>
                  : s.port ? <span className="svc-port-tag mono" title={`Host port ${s.port}`}>:{s.port}</span> : null}
                {tailnetHref && <a href={tailnetHref} target="_blank" rel="noreferrer" className="button small svc-link tailnet" title={tailnetHref} aria-label={`Open ${s.name} on Tailnet (${tailnetHref})`}><Globe size={12} /><span>{shortTailnetLabel(tailnetHref, s.tailnetKind)}</span><ArrowUpRight size={12} /></a>}
              </>}
            </> : <>
              {s.port && <span className="svc-port-tag mono" title={`Host port ${s.port}`}>:{s.port}</span>}
              {isStopped(s) && !s.job && !s.manual && <button className="button small primary svc-primary" disabled={locked(s)} aria-label={`Start ${s.name}`} onClick={() => control(s, 'start')}><Play size={13} className={busy(s, 'start') ? 'spin' : ''} /> {busy(s, 'start') ? 'Starting…' : 'Start'}</button>}
            </>}
          </div>;
          return <li key={s.id} className={`svc ${open ? 'open' : ''}`}>
            <div className="svc-row">
              <button type="button" className="svc-main" aria-expanded={open} aria-controls={open ? det : undefined} onClick={() => setOpenId(open ? null : s.id)}>
                <span className={`svc-dot ${tone(s)}`} aria-hidden="true" />
                <span className="svc-text"><strong title={s.name}>{s.name}</strong><span className={tone(s) === 'bad' ? 'svc-fact bad' : 'svc-fact'}>{fact(s)}</span></span>
              </button>
              {actions}
              <ChevronDown size={16} className="svc-chevron" aria-hidden="true" />
            </div>
            {open && <div className="svc-details" id={det}>
              {s.missing && <p className="svc-warn"><AlertTriangle size={14} /> {s.missing.exec ? `Program missing: ${s.missing.exec}` : `Folder missing: ${s.missing.dir}`}</p>}
              <dl className="svc-facts">
                {s.job ? <>
                  <div><dt>Schedule</dt><dd className="mono">{s.job.timer || 'None'}</dd></div>
                  <div><dt>Last run</dt><dd>{rel(s.job.lastExit || s.job.lastStart)}{s.job.lastStart && s.job.lastExit && <> · {s.job.result === 'success' ? 'OK' : `failed (${s.job.result}${s.job.exitStatus ? `, exit ${s.job.exitStatus}` : ''})`}, {Math.max(0, Math.round((Date.parse(s.job.lastExit) - Date.parse(s.job.lastStart)) / 1000))}s</>}</dd></div>
                </> : <>
                  <div><dt>Host address</dt><dd>
                    {localHref ? <span className="svc-url-row">
                      <a href={localHref} target="_blank" rel="noreferrer" className="svc-detail-link mono">{localHref} <ArrowUpRight size={12} /></a>
                      <button type="button" className="svc-copy" aria-label={`Copy ${localHref}`} title="Copy address" onClick={() => copyText(localHref, 'Address copied')}><Copy size={12} /></button>
                    </span> : <span className="mono">{s.port ? `:${s.port}` : 'None'}</span>}
                    {s.ports && s.ports.length > 1 && <span className="dim mono"> · also {s.ports.filter(p => p !== s.port).map(p => `:${p}`).join(', ')}</span>}
                    {s.responding !== undefined && up && <span className={s.responding ? 'lime' : 'red'}> · {s.responding ? 'responding' : 'not responding'}</span>}
                  </dd></div>
                  <div><dt>Tailnet link</dt><dd>
                    {tailnetHref ? <span className="svc-url-row">
                      <a href={tailnetHref} target="_blank" rel="noreferrer" className="svc-detail-link mono">{tailnetHref} <ArrowUpRight size={12} /></a>
                      <button type="button" className="svc-copy" aria-label={`Copy ${tailnetHref}`} title="Copy tailnet link" onClick={() => copyText(tailnetHref, 'Tailnet link copied')}><Copy size={12} /></button>
                      {tailnetKindLabel(s.tailnetKind) && <span className="dim">· {tailnetKindLabel(s.tailnetKind)}</span>}
                    </span> : <span className="dim">{s.port ? (s.localOnly ? 'Local only (127.0.0.1)' : power.tailnetHost ? 'Not exposed' : 'Tailscale unavailable') : 'None'}</span>}
                  </dd></div>
                  <div><dt>Crash recovery</dt><dd>{s.restart === 'always' || s.restart === 'on-failure' ? 'Restarts automatically' : 'None'}</dd></div>
                </>}
                <div><dt>Unit</dt><dd className="mono">{s.unit} <span className="dim">· {s.scope === 'user' ? 'user' : 'system'}</span></dd></div>
              </dl>
              {!s.manual && <div className="svc-switches">
                <label className="svc-switch"><span>{bootLabel(s)}{bootHint(s) && <small>{bootHint(s)}</small>}</span>
                  <Switch aria-label={`${bootLabel(s)}: ${s.name}`} checked={s.bootEnabled} disabled={!token || !!pending || !s.manageable} onCheckedChange={on => setBoot(s, on)} /></label>
                <label className="svc-switch"><span>Keep server awake while running{!power.installed && <small>Needs the admin setup.</small>}</span>
                  <Switch aria-label={`Keep server awake while ${s.name} is running`} checked={s.preventSleep} disabled={disabled} onCheckedChange={checked => save({...power.config, services: {...power.config.services, [s.id]: checked}})} /></label>
              </div>}
              {!s.manual && <div className="svc-actions">
                {s.job && isStopped(s) && <button className="button small" disabled={locked(s)} aria-label={`Run ${s.name} now`} onClick={() => control(s, 'start')}><Play size={13} className={busy(s, 'start') ? 'spin' : ''} /> Run now</button>}
                {up && !s.job && <button className="button small" disabled={locked(s)} aria-label={`Restart ${s.name}`} onClick={() => control(s, 'restart')}><RefreshCw size={13} className={busy(s, 'restart') ? 'spin' : ''} /> Restart</button>}
                {up && !self && <button className="button small" disabled={locked(s)} aria-label={`Stop ${s.name}`} onClick={() => control(s, 'stop')}><PowerIcon size={13} className={busy(s, 'stop') ? 'spin' : ''} /> Stop</button>}
                {s.scope === 'system' && !power.serviceControl && <span className="control-hint">Start and stop need the updated admin setup.</span>}
                {s.manageable && <button className="text-button svc-retire" disabled={!token || !!pending} aria-label={`Retire ${s.name}`} onClick={() => retire(s)}>Retire…</button>}
              </div>}
              {s.error && <p className="service-error">{s.error}</p>}
            </div>}
          </li>;
        };
        const order = (a: HostedService, b: HostedService) => Number(isUp(b)) - Number(isUp(a));
        const svcs = power.services.filter(s => !s.job).sort(order), jobs = power.services.filter(s => s.job);
        return <Panel title="Apps & services" sub={`${power.services.filter(s => !s.job && isUp(s)).length} of ${svcs.length} running`} className="svc-panel">
          <ul className="svc-list">{svcs.map(row)}</ul>
          {!!jobs.length && <><h3 className="svc-group">Scheduled jobs</h3><ul className="svc-list">{jobs.map(row)}</ul></>}
        </Panel>;
      })()}
      {!!power.retired?.length && <details className="panel svc-retired">
        <summary><span>Retired services</span><span className="dim">{power.retired.length}</span><ChevronDown size={16} className="svc-chevron" aria-hidden="true" /></summary>
        <p className="svc-retired-note">Moved out of systemd. Restore brings one back, stopped and off at boot.</p>
        <ul className="svc-list">{power.retired.map(r => <li className="retired-row" key={r.scope + r.id}>
          <div><strong className="mono">{r.unit}</strong><span>{r.scope === 'user' ? 'User' : 'System'}{r.timer ? ` · with ${r.timer}` : ''} · retired {rel(r.retiredAt)}</span></div>
          <button className="button small" disabled={!token || !!pending || (r.scope === 'system' && !power.serviceManage)} aria-label={`Restore ${r.unit}`} onClick={() => retiredDo(r, 'restore')}><RotateCcw size={13} /> Restore</button>
          <button className="button small icon-only danger-outline" disabled={!token || !!pending || (r.scope === 'system' && !power.serviceManage)} aria-label={`Delete ${r.unit} permanently`} title="Delete permanently" onClick={() => retiredDo(r, 'purge')}><Trash2 size={14} /></button>
        </li>)}</ul>
      </details>}
    </> : draft && <>
      <div className="sleep-schedule">
        <div className="schedule-ends">
          <div><span className="schedule-icon"><Moon size={22} /></span><div><small>Sleep attempt</small><strong>{power.config.sleepTime}</strong></div></div>
          <div className="schedule-mid"><span>{power.config.enabled ? `${sleepLength(power.config.sleepTime, power.config.wakeTime)} of power saving` : 'Schedule disabled'}</span></div>
          <div><span className="schedule-icon morning"><Sun size={22} /></span><div><small>Wake up</small><strong>{power.config.wakeTime}</strong></div></div>
        </div>
        <DayTimeline sleep={draft.sleepTime} wake={draft.wakeTime} enabled={draft.enabled} timezone={power.timezone} />
        <div className="schedule-foot">
          <span><Clock size={13} /> Next attempt: {power.nextAttempt || 'Not scheduled'} · {power.timezone}</span>
          <SleepNowButton token={token} hostname={hostname} user={user} wakeTime={power.config.wakeTime} timezone={power.timezone} powerInstalled={power.installed} onRefreshed={() => { void refresh(); }} />
        </div>
      </div>
      <Panel title="Last nightly check" sub={power.lastAttempt || 'No previous attempt recorded'} action={<Pill on={/resum|suspend/i.test(power.lastOutcome)}>{power.lastOutcome}</Pill>}>
        <div className="sleep-history">{power.lastReasons.length ? <ul>{power.lastReasons.map(r => <li key={r}>{r}</li>)}</ul> : <p>No blocking reasons recorded in the latest check.</p>}
          <div><Clock size={14} /><span>Next attempt: {power.nextAttempt || 'Not scheduled'} · Timer {power.timerState}</span></div></div>
      </Panel>
      <form onSubmit={e => { e.preventDefault(); save(draft); }} className="power-form">
        <Panel title="Nightly sleep schedule" sub="Automatically puts this computer to sleep at night and wakes it up in the morning.">
          <div className="setting-row"><div><label htmlFor="night-enabled">Automatic nightly sleep</label><p>Puts the server to sleep at night when nothing important is running.</p></div>
            <Switch id="night-enabled" checked={draft.enabled} disabled={disabled} onCheckedChange={enabled => setDraft({...draft, enabled})} /></div>
          <div className="schedule-inputs">
            <div><label htmlFor="sleep-time">Sleep at</label><input id="sleep-time" type="time" required value={draft.sleepTime} disabled={disabled} onChange={e => setDraft({...draft, sleepTime: e.target.value})} /></div>
            <div><label htmlFor="wake-time">Wake at</label><input id="wake-time" type="time" required value={draft.wakeTime} disabled={disabled} onChange={e => setDraft({...draft, wakeTime: e.target.value})} /></div>
            <p>Uses {power.timezone} time. If the server is busy, it stays awake that night.</p>
          </div>
        </Panel>
        <Panel title="Keep awake rules" sub="Choose what should keep this computer from going to sleep.">
          <div className="setting-row"><div><label htmlFor="ssh-block">Remote terminal connections (SSH)</label><p>Stays awake whenever someone is connected over SSH.</p></div>
            <Switch id="ssh-block" disabled={disabled} checked={draft.blockSsh} onCheckedChange={blockSsh => setDraft({...draft, blockSsh})} /></div>
          <div className="setting-row"><div><label htmlFor="tmux-block">Active terminal workspaces</label><p>Includes AI coding tools waiting for input in a workspace.</p></div>
            <Switch id="tmux-block" disabled={disabled} checked={draft.blockTmux} onCheckedChange={blockTmux => setDraft({...draft, blockTmux})} /></div>
          <div className="fixed-safeguards"><ShieldCheck size={16} /><div><strong>Automatic protection is always on</strong>
            <ul>{['High CPU usage', 'Busy containers', 'Active downloads or uploads', 'Backups & file transfers', 'GPU tasks in progress', 'Active sleep blocks'].map(x => <li key={x}>{x}</li>)}</ul></div></div>
        </Panel>
        <div className={`save-settings ${dirty ? 'dirty' : ''}`}>
          <span>{dirty ? <><i /> Unsaved changes</> : <><Check size={13} /> Settings match the saved policy</>}</span>
          <button type="button" className="button" disabled={saving || !dirty} onClick={() => setDraft(structuredClone(power.config))}>Reset</button>
          <button className="button primary" disabled={disabled || !dirty}>{saving ? 'Saving…' : 'Save settings'}</button>
        </div>
      </form>
      <DesktopPanel token={token} />
    </>}
  </div>;
}
