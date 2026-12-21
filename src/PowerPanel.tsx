import {useCallback, useEffect, useState} from 'react';
import {AlertTriangle, Archive, ArrowUpRight, Check, Clock, Globe, Info, Monitor, MonitorOff, Moon, Play, Power as PowerIcon, RefreshCw, RotateCcw, ShieldCheck, Sun, Trash2} from 'lucide-react';
import {toast} from 'sonner';
import {Switch, useConfirm} from './components/ui';
import {PowerSetupNotice} from './components/PowerSetup';
import {Empty, Panel, Pill, Skeleton} from './components/panels';
import {apiPost, getCached, setCached, usePolled} from './lib/format';

type Config = {enabled: boolean; sleepTime: string; wakeTime: string; blockSsh: boolean; blockTmux: boolean; services: Record<string, boolean>};
type HostedService = {id: string; remoteUrl?: string; unit: string; name: string; description: string; scope: string; state: string; subState: string; pid: number | null; memory: number | null; cpuSeconds: number | null; startedAt: string | null; bootEnabled: boolean; restart: string; type: string; preventSleep: boolean; blockingNow: boolean; url?: string; port?: number; manual?: boolean; error?: string; responding?: boolean; endpointStatus?: number; bootTarget?: string; manageable?: boolean; missing?: {exec?: string; dir?: string}; job?: {timer: string | null; next: string | null; lastStart: string | null; lastExit: string | null; result: string | null; exitStatus: number}};
type RetiredUnit = {id: string; scope: 'user' | 'system'; unit: string; timer: string | null; retiredAt: string; wasEnabled: boolean};
type Power = {setupCommand: string; installed: boolean; serviceControl?: boolean; serviceManage?: boolean; retired?: RetiredUnit[]; config: Config; configError?: string; timezone: string; timerState: string; nextAttempt: string | null; lastAttempt: string | null; lastOutcome: string; lastReasons: string[]; services: HostedService[]; error?: string};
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

export default function PowerPanel({mode, token}: {mode: 'services' | 'settings'; token?: string}) {
  const cachedPower = getCached<Power>('/api/power');
  const [power, setPower] = useState<Power | null>(cachedPower), [draft, setDraft] = useState<Config | null>(() => cachedPower ? structuredClone(cachedPower.config) : null);
  const [error, setError] = useState(''), [saving, setSaving] = useState(false), [pending, setPending] = useState<string | null>(null);
  const ask = useConfirm();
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
    setPending(s.id);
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
  const setBoot = (s: HostedService, on: boolean) => post(s.id, {kind: 'service', id: s.id, action: on ? 'enable' : 'disable'}, `${s.name}: updated`);
  const retire = async (s: HostedService) => {
    const timer = s.bootTarget && s.bootTarget !== s.unit ? s.bootTarget : s.job?.timer;
    if (!(await ask({title: `Retire ${s.name}?`, confirm: 'Retire service', destructive: true,
      body: `${s.unit}${timer ? ` and ${timer}` : ''} will be stopped, turned off at boot, and moved to Retired services with any override files. Nothing is deleted — you can restore it later.`}))) return;
    await post(s.id, {kind: 'service', id: s.id, action: 'retire'}, `${s.name}: retired`);
  };
  const retiredDo = async (r: RetiredUnit, action: 'restore' | 'purge') => {
    if (action === 'purge' && !(await ask({title: `Delete ${r.unit} permanently?`, confirm: 'Delete permanently', destructive: true, body: `The retired unit files for ${r.unit} will be removed. This can't be undone.`}))) return;
    await post(r.id, {kind: 'retired', id: r.id, scope: r.scope, action}, action === 'restore' ? 'Service restored' : 'Deleted');
  };
  const disabled = saving || !token || !power?.installed;
  if (!power) return error ? <div className="error-banner">{error}</div> : <div className="power-view"><div className="power-summary">{[0, 1, 2].map(i => <div key={i}><Skeleton h={44} /></div>)}</div><Skeleton h={260} /></div>;
  const serviceUrl = (s: HostedService) => !window.location.hostname.endsWith('.ts.net') ? s.url : s.id === 'user:homebase.service' ? window.location.origin : s.remoteUrl?.replaceAll('{hostname}', window.location.hostname);
  const startup = (s: HostedService) => s.manual ? 'Running manually' : s.bootEnabled ? 'Starts at boot' : s.type === 'oneshot' ? 'Scheduled / on demand' : 'Not enabled at boot';
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(power.config);
  const active = power.services.filter(s => s.state === 'active'), blocking = power.services.filter(s => s.blockingNow);
  const notice = (title: string, text: string) => <PowerSetupNotice token={token} title={title} text={text} command={power.setupCommand} onDone={() => { void refresh(); }} />;

  return <div className="power-view">
    {error && <div role="alert" className="error-banner">{error}</div>}
    {power.configError && <div className="error-banner">{power.configError}</div>}
    {!power.installed && notice('One-time administrator setup', 'Monitoring is live. Confirm your password once to let Homebase save sleep settings.')}
    {mode === 'services' && power.installed && !power.serviceControl && power.services.some(s => s.scope === 'system') &&
      notice('Enable start/stop for system services', 'User apps can be controlled now. Confirm your password once to also allow start, stop and restart for system services such as Ollama.')}
    {mode === 'services' ? <>
      <div className="power-summary">
        <div><span className="summary-icon"><Globe size={17} /></span><div><strong>{active.length}<small> / {power.services.length}</small></strong><span>services running</span></div></div>
        <div><span className={`summary-icon ${blocking.length ? 'amber' : ''}`}><ShieldCheck size={17} /></span><div><strong>{blocking.length}</strong><span>{blocking.length ? `blocking sleep: ${blocking.map(s => s.name).join(', ')}` : 'preventing sleep'}</span></div></div>
        <div><span className="summary-icon violet"><Moon size={17} /></span><div><strong>{power.config.enabled ? power.config.sleepTime : 'Off'}</strong><span>nightly sleep attempt</span></div></div>
      </div>
      <Panel title="Apps & services" sub="Background apps running on this computer" action={<button className="text-button" onClick={refresh}><RefreshCw size={14} /> Refresh</button>}>
        {!power.services.length ? <Empty icon={Globe} title="No custom services found" /> : <div className="hosted-services">{power.services.map(s => {
          const url = serviceUrl(s), up = s.state === 'active' || (!!s.job && s.state === 'activating'), locked = !token || !!pending || (s.scope === 'system' && !power.serviceControl);
          return <article className={`hosted-service ${up ? 'up' : 'down'}`} key={s.id}>
            <div className="hosted-title"><span className="hosted-icon"><Globe size={19} /></span>
              <div><h3 title={s.name}>{s.name}</h3>{s.description && s.description !== s.unit && s.description !== s.name && <p>{s.description}</p>}</div>
              {s.job && !up ? <span className={`status ${s.job.result && s.job.result !== 'success' ? 'failed' : 'muted'}`}><i />{s.job.result && s.job.result !== 'success' ? 'Last run failed' : 'Scheduled job'}</span>
                : <Pill on={up}>{up ? (s.job ? 'Running now' : s.subState || 'active') : s.state}</Pill>}</div>
            <div className="service-meta"><span className="mono">{s.unit}</span><span>·</span><span>{s.scope === 'user' ? 'User service' : 'System service'}</span>{url && up && <a href={url} target="_blank" rel="noreferrer" className="service-open">Open <ArrowUpRight size={13} /></a>}</div>
            {s.job ? <div className="service-metrics">
              <div><span>Schedule</span><strong className="mono">{s.job.timer || 'Manual only'}</strong></div><div><span>Next run</span><strong>{up ? 'Running now…' : rel(s.job.next)}</strong></div>
              <div><span>Last run</span><strong>{rel(s.job.lastExit || s.job.lastStart)}</strong>{s.job.lastStart && s.job.lastExit && <small className={s.job.result === 'success' ? 'lime' : 'service-error'}>{s.job.result === 'success' ? 'Succeeded' : `Failed (${s.job.result}${s.job.exitStatus ? `, exit ${s.job.exitStatus}` : ''})`} · took {Math.max(0, Math.round((Date.parse(s.job.lastExit) - Date.parse(s.job.lastStart)) / 1000))}s</small>}</div>
              <div><span>Type</span><strong>Runs, then exits</strong></div>
            </div> : <div className="service-metrics">
              <div><span>Endpoint</span><strong className="mono">{s.port ? `:${s.port}` : 'Background'}</strong>{s.responding !== undefined && <small className={s.responding ? 'lime' : 'service-error'}>{s.responding ? 'Responding' : 'Not responding'}</small>}</div>
              <div><span>Uptime</span><strong>{up ? duration(s.startedAt) : '—'}</strong></div>
              <div><span>Memory</span><strong>{s.memory === null ? '—' : `${(s.memory / 1024 / 1024).toFixed(0)} MB`}</strong></div>
              <div><span>Startup</span><strong className={s.bootEnabled ? 'lime' : ''}>{startup(s)}</strong></div>
            </div>}
            {!s.manual && <div className="service-controls">
              {s.job && !up ? <button className="button small primary" disabled={locked} onClick={() => control(s, 'start')}><Play size={13} className={pending === s.id ? 'spin' : ''} /> {pending === s.id ? 'Starting…' : 'Run now'}</button>
              : up ? <><button className="button small" disabled={locked} onClick={() => control(s, 'restart')}><RefreshCw size={13} className={pending === s.id ? 'spin' : ''} /> Restart</button>
                  {s.id !== 'user:homebase.service' && <button className="button small danger-outline" disabled={locked} onClick={() => control(s, 'stop')}><PowerIcon size={13} /> Stop</button>}</>
              : <button className="button small primary" disabled={locked} onClick={() => control(s, 'start')}><Play size={13} className={pending === s.id ? 'spin' : ''} /> {pending === s.id ? 'Starting…' : 'Start'}</button>}
              {s.scope === 'system' && !power.serviceControl && <span className="control-hint">System service · needs updated admin setup</span>}
              {s.manageable && <button className="text-button retire-button" disabled={!token || !!pending} onClick={() => retire(s)}><Archive size={13} /> Retire</button>}
            </div>}
            {s.missing && <p className="service-missing"><AlertTriangle size={13} /> {s.missing.exec ? `Program missing: ${s.missing.exec}` : `Folder missing: ${s.missing.dir}`}{s.manageable ? ' — consider retiring it.' : ''}</p>}
            {!s.manual && <div className="service-policy"><div><strong>{s.job ? 'Schedule on' : 'Start at boot'}</strong><p>{!s.manageable && s.scope === 'system' && !power.serviceManage ? 'System service · needs updated admin setup to change.'
              : s.id === 'user:homebase.service' ? 'Homebase always starts at boot.' : s.job ? `Runs on its timer${s.bootTarget ? ` (${s.bootTarget})` : ''} when on.` : 'Starts automatically after a reboot when on.'}</p></div>
              <Switch aria-label={`${s.job ? 'Schedule' : 'Start at boot'}: ${s.name}`} checked={s.bootEnabled} disabled={!token || !!pending || !s.manageable} onCheckedChange={on => setBoot(s, on)} /></div>}
            <div className="service-policy"><div><strong>Prevent sleep while running</strong><p>{s.preventSleep ? 'Keeps the server awake whenever this service is active.' : 'Allows sleep; the process resumes when the server wakes.'}</p></div>
              <Switch aria-label={`Prevent sleep while ${s.name} is running`} checked={s.preventSleep} disabled={disabled || !!s.manual} onCheckedChange={checked => save({...power.config, services: {...power.config.services, [s.id]: checked}})} /></div>
            <div className="service-recovery">{s.restart === 'always' || s.restart === 'on-failure' ? <Check size={13} /> : <Info size={13} />}
              <span>{s.restart === 'always' || s.restart === 'on-failure' ? `Auto-recovers · restart ${s.restart.replaceAll('-', ' ')}` : 'No automatic crash recovery'}</span>
              {s.blockingNow && <span className="blocking-label"><AlertTriangle size={12} /> Blocking sleep now</span>}</div>
            {s.error && <p className="service-error">{s.error}</p>}
          </article>;
        })}</div>}
      </Panel>
      {!!power.retired?.length && <Panel title="Retired services" sub="Stopped, off at boot and out of systemd. Restore brings one back, stopped and off at boot.">
        <div className="retired-list">{power.retired.map(r => <div className="retired-row" key={r.scope + r.id}>
          <div><strong className="mono">{r.unit}</strong><span>{r.scope === 'user' ? 'User service' : 'System service'}{r.timer ? ` · with ${r.timer}` : ''} · retired {rel(r.retiredAt)}</span></div>
          <button className="button small" disabled={!token || !!pending || (r.scope === 'system' && !power.serviceManage)} onClick={() => retiredDo(r, 'restore')}><RotateCcw size={13} /> Restore</button>
          <button className="button small danger-outline" disabled={!token || !!pending || (r.scope === 'system' && !power.serviceManage)} onClick={() => retiredDo(r, 'purge')}><Trash2 size={13} /> Delete permanently</button>
        </div>)}</div>
      </Panel>}
      <div className="power-explainer"><Info size={16} /><p>Turning off a service’s sleep block does not bypass your CPU, network, backup, GPU, SSH, or tmux safeguards. Suspend pauses running services in memory; they continue after wake. Boot-enabled services also return after a reboot.</p></div>
    </> : draft && <>
      <div className="sleep-schedule">
        <div className="schedule-ends">
          <div><span className="schedule-icon"><Moon size={22} /></span><div><small>Sleep attempt</small><strong>{power.config.sleepTime}</strong></div></div>
          <div className="schedule-mid"><span>{power.config.enabled ? `${sleepLength(power.config.sleepTime, power.config.wakeTime)} of power saving` : 'Schedule disabled'}</span></div>
          <div><span className="schedule-icon morning"><Sun size={22} /></span><div><small>Wake up</small><strong>{power.config.wakeTime}</strong></div></div>
        </div>
        <DayTimeline sleep={draft.sleepTime} wake={draft.wakeTime} enabled={draft.enabled} timezone={power.timezone} />
        <div className="schedule-foot"><span><Clock size={13} /> Next attempt: {power.nextAttempt || 'Not scheduled'}</span><span>{power.timezone}</span></div>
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
