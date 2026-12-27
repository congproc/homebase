import {useCallback, useEffect, useRef, useState} from 'react';
import {AlertTriangle, ArrowUpRight, BarChart3, Box, Check, Download, Gauge, Globe, HardDrive, Lock, Moon, Plug, Power, RefreshCw, RotateCw, ShieldCheck, Terminal, Trash2, Zap} from 'lucide-react';
import {toast} from 'sonner';
import {Dialog, DialogContent, DialogDescription, DialogTitle, useConfirm} from './components/ui';
import {Panel, Pill, Skeleton} from './components/panels';
import {ago, apiPost, bytes, getCached, nextWakeSummary, setCached} from './lib/format';
import {clearAllOfflineData, clearOfflineHistory, getOfflineStats, saveRetentionSettings} from './lib/offline-store';
import type {OfflineStats} from './lib/offline-store';
import {SetupPasswordDialog} from './components/PowerSetup';
import type {SetupState} from './components/PowerSetup';
import type {FeatureId, Features} from './lib/types';

/* ---------- SetupPanel ---------- */
export function SetupPanel({token, user}: {token?: string; user?: string}) {
  const [s, setS] = useState<SetupState | null>(null);
  const [dialog, setDialog] = useState<'power' | 'tailscale' | null>(null);
  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/v1/setup', {cache: 'no-store'});
      if (!r.ok) return;
      const j = await r.json() as {data?: SetupState};
      if (j.data) setS(j.data);
    } catch { /* unavailable */ }
  }, []);
  useEffect(() => { void load(); }, [load]);
  if (!s) return null;

  const powerOutdated = s.power.installed && s.power.outdated.length > 0;
  return <Panel title="Quick setup" sub="Turn on server controls and phone access using your password — no terminal needed">
    <div className="feature-list">
      <div className="feature-row">
        <span className="feature-icon"><ShieldCheck size={16} /></span>
        <div>
          <strong>Server controls</strong>
          <small>{s.power.ready
            ? 'Sleep schedules, service controls, drive health checks, and restart/power off are ready.'
            : powerOutdated
              ? 'Server controls need a quick refresh after your recent update.'
              : 'Enables sleep schedules, service controls, drive health checks, and restart/power off.'}</small>
        </div>
        {s.power.ready
          ? <Pill on>Ready</Pill>
          : <button className="button small primary" disabled={!token} onClick={() => setDialog('power')}>
              <Lock size={13} /> {powerOutdated ? 'Refresh with password' : 'Set up with password'}
            </button>}
      </div>
      <div className="feature-row">
        <span className="feature-icon"><Globe size={16} /></span>
        <div>
          <strong>Phone access (Tailscale)</strong>
          <small>{s.tailscale.ready && s.tailscale.origin
            ? <>Ready at <a href={s.tailscale.origin} target="_blank" rel="noreferrer">{s.tailscale.origin.replace(/^https:\/\//, '')}</a> · <a href={`${s.tailscale.origin}/fleet`}>Open Fleet</a></>
            : s.tailscale.loggedIn
              ? 'Ready to turn on so you can open Homebase from your phone.'
              : s.tailscale.error || 'Sign in to Tailscale on this computer to open Homebase from your phone.'}</small>
        </div>
        {s.tailscale.ready
          ? <Pill on>Active</Pill>
          : s.tailscale.loggedIn
            ? <button className="button small primary" disabled={!token} onClick={() => setDialog('tailscale')}>
                <Lock size={13} /> Enable access
              </button>
            : <Pill on={false}>Unavailable</Pill>}
      </div>
    </div>
    <SetupPasswordDialog
      open={dialog !== null}
      action={dialog ?? 'power'}
      user={user || s.username}
      retryAfter={s.retryAfter}
      token={token}
      onClose={() => setDialog(null)}
      onDone={next => {
        setS(next);
        toast.success(dialog === 'power' ? 'Server controls are ready' : 'Phone access is now active');
      }}
    />
  </Panel>;
}

/* ---------- OfflineCachePanel ---------- */
export function OfflineCachePanel() {
  const [stats, setStats] = useState<OfflineStats | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setStats(await getOfflineStats());
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!stats) return null;
  const pct = Math.min(100, Math.round((stats.totalBytes / Math.max(1, stats.budgetBytes)) * 100));

  async function onClearHistory() {
    setBusy(true);
    await clearOfflineHistory();
    await load();
    setBusy(false);
    toast.success('Saved history cleared');
  }

  async function onClearAll() {
    setBusy(true);
    await clearAllOfflineData();
    await load();
    setBusy(false);
    toast.success('All offline data cleared');
  }

  async function onChangeTtl(hours: number) {
    setBusy(true);
    await saveRetentionSettings({...stats!.settings, snapshotTtlHours: hours});
    await load();
    setBusy(false);
    toast.success(`Offline snapshots kept for ${hours >= 24 ? `${hours / 24} days` : `${hours} hours`}`);
  }

  async function onChangeBudget(mb: number) {
    setBusy(true);
    await saveRetentionSettings({...stats!.settings, budgetBytes: mb * 1024 * 1024});
    await load();
    setBusy(false);
    toast.success(`Offline storage limit set to ${mb} MB`);
  }

  return <Panel title="Offline mode" sub="Keeps recent stats on this device so Homebase still opens when your server is offline"
    action={<Pill on={stats.swActive}>{stats.swActive ? 'Ready' : 'Online only'}</Pill>}>
    <div className="feature-list">
      <div className="feature-row">
        <span className="feature-icon"><HardDrive size={16} /></span>
        <div>
          <strong>{bytes(stats.totalBytes)} saved on this device</strong>
          <small>{bytes(stats.budgetBytes)} limit ({pct}% used) · passwords and private logs are never saved.</small>
        </div>
        <button className="button small danger-outline" disabled={busy || (stats.snapshotBytes === 0 && stats.rollupBytes === 0)} onClick={() => void onClearAll()}>
          <Trash2 size={13} /> Clear saved data
        </button>
      </div>
    </div>
    <details className="details-box">
      <summary>Storage settings &amp; breakdown</summary>
      <div className="details-grid">
        <small className="dim">App files: {bytes(stats.assetBytes)} · Last view: {bytes(stats.snapshotBytes)} · History ({stats.rollupCount} entries): {bytes(stats.rollupBytes)}</small>
        <div className="details-controls">
          <div className="details-control-group">
            <span>Keep snapshots</span>
            <div className="segmented small" role="radiogroup" aria-label="Keep snapshots for">
              {([[12, '12h'], [24, '24h'], [72, '3d'], [168, '7d']] as const).map(([hours, label]) => (
                <button key={hours} type="button" role="radio" aria-checked={stats.settings.snapshotTtlHours === hours}
                  className={stats.settings.snapshotTtlHours === hours ? 'selected' : ''} disabled={busy}
                  onClick={() => stats.settings.snapshotTtlHours !== hours && void onChangeTtl(hours)}>{label}</button>
              ))}
            </div>
          </div>
          <div className="details-control-group">
            <span>Storage limit</span>
            <div className="segmented small" role="radiogroup" aria-label="Storage limit">
              {[5, 10, 25].map(mb => {
                const active = Math.round(stats.settings.budgetBytes / (1024 * 1024)) === mb;
                return <button key={mb} type="button" role="radio" aria-checked={active}
                  className={active ? 'selected' : ''} disabled={busy}
                  onClick={() => !active && void onChangeBudget(mb)}>{mb} MB</button>;
              })}
            </div>
          </div>
          <button type="button" className="button small details-clear" disabled={busy || stats.rollupCount === 0} onClick={() => void onClearHistory()}>Clear history only</button>
        </div>
      </div>
    </details>
  </Panel>;
}

/* ---------- FeaturesPanel ---------- */
const FINFO: Record<FeatureId, {name: string; icon: React.ElementType; where: string; enable: string}> = {
  docker: {name: 'Containers', icon: Box, where: 'Shown in Services and on Overview', enable: 'Install Docker to manage containers here.'},
  tmux: {name: 'Terminal workspaces', icon: Terminal, where: 'Shown in AI & terminals', enable: 'Install tmux on this computer to manage background terminals.'},
  ai: {name: 'AI tools', icon: Zap, where: 'Shown in AI & terminals and on Overview', enable: 'Install Claude Code, Codex, Antigravity, or Ollama.'},
  traffic: {name: 'Site traffic & alerts', icon: BarChart3, where: 'Shown in Traffic', enable: 'Appears once your hosted sites are configured.'},
  energy: {name: 'Power monitor', icon: Plug, where: 'Shown in Power and on Overview', enable: 'Connect a Tapo P110, P110M, or P115 smart plug.'},
  gpu: {name: 'Graphics card (GPU)', icon: Gauge, where: 'Shown in Resources and on Overview', enable: 'Appears automatically when a supported GPU is present.'},
};
export function FeaturesPanel({features}: {features?: Features}) {
  if (!features) return null;
  const ids = Object.keys(FINFO) as FeatureId[], hidden = ids.filter(id => !features[id]?.on).length;
  return <Panel title="Active features" sub={hidden ? `Showing only what’s installed here (${hidden} hidden)` : 'All features are active on this computer'}>
    <div className="feature-list">{ids.map(id => {
      const f = features[id], info = FINFO[id], Icon = info.icon;
      return f && <div key={id} className={`feature-row${f.on ? '' : ' off'}`}><span className="feature-icon"><Icon size={16} /></span>
        <div><strong>{info.name}</strong><small>{f.on ? info.where : info.enable}</small></div>
        <Pill on={f.on}>{f.on ? 'Shown' : 'Hidden'}</Pill></div>;
    })}</div>
    <p className="feature-foot">Change what's shown under Settings above.</p>
  </Panel>;
}

/* ---------- MachinePower ---------- */
type Machine = {control: boolean; sleepControl?: boolean; setupCommand: string; retryAfter: number};
type SleepPreview = {config?: {wakeTime?: string; enabled?: boolean}; timezone?: string; installed?: boolean};
type MAction = 'sleep' | 'reboot' | 'poweroff';
const MCOPY: Record<MAction, {title: string; verb: string; busy: string}> = {
  sleep: {title: 'Put the server to sleep?', verb: 'Sleep now', busy: 'Sleeping…'},
  reboot: {title: 'Restart the server?', verb: 'Restart', busy: 'Restarting…'},
  poweroff: {title: 'Power off the server?', verb: 'Power off', busy: 'Powering off…'},
};

function useMachineState() {
  const [m, setM] = useState<Machine | null>(() => getCached<Machine>('/api/machine'));
  const refresh = useCallback(async () => {
    try {
      const r = await fetch('/api/machine');
      if (r.ok) setM(setCached('/api/machine', await r.json() as Machine));
    } catch { /* unavailable */ }
  }, []);
  useEffect(() => {
    let live = true;
    fetch('/api/machine').then(r => r.ok ? r.json() : null).then(v => { if (live && v) setM(setCached('/api/machine', v as Machine)); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return [m, setM, refresh] as const;
}

export function MachineActionDialog({action, open, onClose, token, hostname, user, machine, wakeTime, timezone, powerInstalled, onNeedSetup, opener}: {
  action: MAction | null; open: boolean; onClose: () => void; token?: string; hostname?: string; user?: string;
  machine: Machine | null; wakeTime?: string | null; timezone?: string; powerInstalled?: boolean;
  onNeedSetup?: () => void; opener?: React.RefObject<HTMLButtonElement | null>;
}) {
  const [password, setPassword] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) { setPassword(''); setError(''); } }, [open, action]);
  useEffect(() => { if (error && !busy) input.current?.focus(); }, [error, busy]);

  const close = () => { if (!busy) { setPassword(''); setError(''); onClose(); } };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); if (!token || !action || !password) return;
    setBusy(true); setError('');
    try {
      const r = await apiPost<{output?: string}>('/api/machine', token, {action, password});
      setPassword(''); onClose(); toast.success(r.output || 'Done', {duration: 15000});
    } catch (err) { setPassword(''); setError((err as Error).message); } finally { setBusy(false); }
  };

  const c = action ? MCOPY[action] : null;
  const wake = action === 'sleep' ? nextWakeSummary(wakeTime, timezone) : null;
  const needsSleepRefresh = action === 'sleep' && (machine?.sleepControl === false || powerInstalled === false);
  const title = action === 'sleep' && wake ? `Sleep until ${wake.wakeTime}?` : c?.title;

  return <Dialog open={open && !!action} onOpenChange={o => !o && close()}><DialogContent onCloseAutoFocus={e => { if (opener?.current) { e.preventDefault(); opener.current.focus(); } }}>
    <DialogTitle>{title}</DialogTitle>
    <DialogDescription asChild><div className="confirm-body">{action === 'sleep'
      ? <>
          <p><strong>{hostname || 'The server'}</strong> will suspend now{wake
            ? <> and wake automatically <strong>{wake.day} at {wake.wakeTime}</strong> (in {wake.inText}{timezone ? `, ${timezone}` : ''}).</>
            : ' and wake automatically at your scheduled wake time.'}</p>
          <p>Unlike the automatic nightly check, manual sleep suspends immediately even if sessions or services are busy. Connections and the dashboard pause until it wakes up.</p>
        </>
      : action === 'reboot'
        ? <p><strong>{hostname || 'The server'}</strong> restarts. Containers, tmux sessions, coding agents and unsaved work stop; services set to start at boot come back on their own. The dashboard is unreachable for a minute or two.</p>
        : <p><strong>{hostname || 'The server'}</strong> shuts down completely. <strong>It will not turn on again by itself</strong> (no scheduled wake): someone has to press the power button or use Wake-on-LAN. You lose access to it from here until then.</p>}
    </div></DialogDescription>
    {needsSleepRefresh ? <div className="dialog-form">
      <p className="form-help">Sleep now needs a one-time refresh of server controls so Homebase can arm the RTC wake alarm and suspend the server.</p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={close}>Cancel</button>
        {onNeedSetup && <button type="button" className="button primary" disabled={!token} onClick={() => { close(); onNeedSetup(); }}><Lock size={14} /> Refresh with password</button>}
      </div>
    </div> : <form className="dialog-form" onSubmit={submit}>
      <label htmlFor="machine-password">Password for <span className="mono">{user || 'the server account'}</span></label>
      <input ref={input} id="machine-password" type="password" autoComplete="current-password" autoFocus value={password} onChange={e => { setPassword(e.target.value); setError(''); }} disabled={busy} aria-invalid={!!error} aria-describedby="machine-password-help" />
      <p id="machine-password-help" className={error ? 'form-help form-error' : 'form-help'} aria-live="assertive">
        {error || (machine?.retryAfter ? `Too many wrong passwords. Try again in ${Math.ceil(machine.retryAfter / 60)} min.` : null) || 'The login password of the account Homebase runs as on the server. It is checked on the server and never stored.'}</p>
      <div className="dialog-actions"><button type="button" className="button" onClick={close} disabled={busy}>Cancel</button>
        <button className={`button ${action === 'sleep' ? 'primary' : 'destructive'}`} disabled={busy || !password}>
          {action === 'sleep' ? <Moon size={14} /> : action === 'reboot' ? <RotateCw size={14} className={busy ? 'spin' : ''} /> : <Power size={14} />} {busy ? c?.busy : c?.verb}
        </button></div>
    </form>}
  </DialogContent></Dialog>;
}

export function SleepNowButton({token, hostname, user, wakeTime, timezone, powerInstalled, onRefreshed, label}: {
  token?: string; hostname?: string; user?: string; wakeTime?: string | null; timezone?: string;
  powerInstalled?: boolean; onRefreshed?: () => void; label?: string;
}) {
  const [m, setM, refreshMachine] = useMachineState();
  const [open, setOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const wake = nextWakeSummary(wakeTime, timezone);
  return <>
    <button ref={opener} type="button" className="button small primary schedule-sleep-btn" disabled={!token}
      title={wake ? `Sleep now and wake ${wake.day} at ${wake.wakeTime} (in ${wake.inText})` : 'Sleep now and wake at the scheduled wake time'}
      onClick={() => setOpen(true)}>
      <Moon size={13} /> {label ?? (wake ? `Sleep until ${wake.wakeTime}` : 'Sleep now')}
    </button>
    <MachineActionDialog action="sleep" open={open} onClose={() => setOpen(false)} token={token} hostname={hostname} user={user}
      machine={m} wakeTime={wakeTime} timezone={timezone} powerInstalled={powerInstalled}
      onNeedSetup={() => setSetupOpen(true)} opener={opener} />
    <SetupPasswordDialog
      open={setupOpen}
      action="power"
      user={user}
      retryAfter={m?.retryAfter}
      token={token}
      onClose={() => setSetupOpen(false)}
      onDone={() => {
        setM(prev => prev ? setCached('/api/machine', {...prev, control: true, sleepControl: true}) : prev);
        void refreshMachine();
        onRefreshed?.();
        toast.success('Server controls updated — Sleep now is ready');
        setOpen(true);
      }}
    />
  </>;
}

export function MachinePower({token, hostname, user}: {token?: string; hostname?: string; user?: string}) {
  const [m, setM, refreshMachine] = useMachineState();
  const [power, setPower] = useState<SleepPreview | null>(() => getCached<SleepPreview>('/api/power'));
  const [action, setAction] = useState<MAction | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    let live = true;
    fetch('/api/power').then(r => r.ok ? r.json() : null).then(v => { if (live && v) setPower(setCached('/api/power', v as SleepPreview)); }).catch(() => {});
    return () => { live = false; };
  }, []);
  if (!m) return null;
  const open = (a: MAction, e: React.MouseEvent<HTMLButtonElement>) => {
    opener.current = e.currentTarget;
    if (a === 'sleep') {
      const latest = getCached<SleepPreview>('/api/power');
      if (latest) setPower(latest);
      fetch('/api/power').then(r => r.ok ? r.json() : null).then(v => { if (v) setPower(setCached('/api/power', v as SleepPreview)); }).catch(() => {});
    }
    setAction(a);
  };
  const disabled = !token || !m.control, title = m.control ? undefined : 'Needs the updated admin setup';
  const wake = nextWakeSummary(power?.config?.wakeTime, power?.timezone);
  const sleepTitle = !m.control ? title : wake ? `Sleep now and wake ${wake.day} at ${wake.wakeTime} (in ${wake.inText})` : 'Sleep now and wake at the scheduled wake time';
  return <div className="machine-power">
    <button className="button small" disabled={disabled} title={sleepTitle} onClick={e => open('sleep', e)}><Moon size={13} /> Sleep</button>
    <button className="button small" disabled={disabled} title={title ?? 'Restart the server'} onClick={e => open('reboot', e)}><RotateCw size={13} /> Restart</button>
    <button className="button small danger-outline" disabled={disabled} title={title ?? 'Power off the server'} onClick={e => open('poweroff', e)}><Power size={13} /> Power off</button>
    {!m.control && <button className="button small machine-setup" onClick={() => setSetupOpen(true)}><Lock size={13} /> <span>Set up controls</span></button>}
    <SetupPasswordDialog
      open={setupOpen}
      action="power"
      user={user}
      retryAfter={m.retryAfter}
      token={token}
      onClose={() => setSetupOpen(false)}
      onDone={() => {
        setM(prev => prev ? setCached('/api/machine', {...prev, control: true, sleepControl: true}) : prev);
        void refreshMachine();
        toast.success('Admin & power controls are ready');
      }}
    />
    <MachineActionDialog action={action} open={!!action} onClose={() => setAction(null)} token={token} hostname={hostname} user={user}
      machine={m} wakeTime={power?.config?.wakeTime} timezone={power?.timezone} powerInstalled={power?.installed}
      onNeedSetup={() => setSetupOpen(true)} opener={opener} />
  </div>;
}

/* ---------- UpdatePanel ---------- */
type UpdateState = {
  current: string; instance: string; repo: string; sourceCheckout: boolean; method: 'release' | 'git'; blocked: string | null; autoCheck: boolean;
  latest: {version: string; name: string; notes: string; url: string; publishedAt: string} | null; available: boolean; checkedAt: number | null; error: string | null;
  job: {state: 'downloading' | 'installing' | 'done' | 'failed'; version: string; at: number; error?: string; log?: string} | null;
  rootIntegration: {installed: boolean; outdated: string[]; command?: string};
};
export function UpdatePanel({token, user, now, autoStart = 0}: {token?: string; user?: string; now: number; autoStart?: number}) {
  const ask = useConfirm();
  const [u, setU] = useState<UpdateState | null>(() => getCached<UpdateState>('/api/update')), [busy, setBusy] = useState<'check' | 'apply' | null>(null), [waitingFor, setWaitingFor] = useState<string | null>(null), [refreshOpen, setRefreshOpen] = useState(false);
  const startedFrom = useRef<string | null>(null), handled = useRef(0);
  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/update', {signal: AbortSignal.timeout(8000)}); if (!r.ok) return;
      const j = setCached('/api/update', await r.json() as UpdateState); setU(j);
      if (!startedFrom.current && (j.job?.state === 'installing' || j.job?.state === 'downloading')) { startedFrom.current = j.instance; setWaitingFor(j.job.version); }
      if (startedFrom.current && j.instance !== startedFrom.current) { toast.success(`Updated to Homebase ${j.current}`); setTimeout(() => window.location.reload(), 800); }
      if (j.job?.state === 'failed' && startedFrom.current) { startedFrom.current = null; setWaitingFor(null); }
    } catch { /* restarting */ }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (!waitingFor) return; const t = setInterval(load, 2000); return () => clearInterval(t); }, [waitingFor, load]);
  const check = async () => {
    setBusy('check');
    try {
      const j = await apiPost<UpdateState>('/api/update', token, {action: 'check'}); setU(j);
      if (j.error) toast.error(j.error); else toast.success(j.available ? `Homebase ${j.latest?.version} is available` : 'Homebase is up to date');
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  };
  const apply = useCallback(async (u: UpdateState) => {
    if (!u.latest) return;
    if (u.blocked) { toast.error(u.blocked); return; }
    if (!(await ask({title: `Update to Homebase ${u.latest.version}?`, confirm: 'Update and restart', body: <><p>Homebase will install version {u.latest.version} and restart automatically. All of your settings are kept.</p>
      <p>The page will reload on its own after a few seconds.</p></>}))) return;
    setBusy('apply');
    try { startedFrom.current = u.instance; setWaitingFor(u.latest.version); setU(await apiPost<UpdateState>('/api/update', token, {action: 'apply'})); }
    catch (e) { startedFrom.current = null; setWaitingFor(null); toast.error((e as Error).message); } finally { setBusy(null); }
  }, [ask, token]);
  useEffect(() => { if (autoStart && autoStart !== handled.current && u) { handled.current = autoStart; void apply(u); } }, [autoStart, u, apply]);
  if (!u) return <Panel title="Homebase" sub="App version and updates"><div className="update-body"><Skeleton h={18} w="60%" /></div></Panel>;
  const job = u.job, updating = !!waitingFor || job?.state === 'installing' || job?.state === 'downloading';
  const status = updating ? <Pill on>Updating…</Pill> : u.available ? <span className="status warn"><i />Update available</span> : u.latest ? <Pill on>Up to date</Pill> : null;
  return <Panel title="Homebase" className="update-panel" sub={<>Version <span className="mono">{u.current}</span> · updates from <a href={`https://github.com/${u.repo}/releases`} target="_blank" rel="noreferrer">github.com/{u.repo}</a></>}
    action={<button className="button small" onClick={check} disabled={!!busy || updating}><RefreshCw size={13} className={busy === 'check' ? 'spin' : ''} /> Check now</button>}>
    <div className="update-body">
      <div className="update-row"><div>
        <strong>{updating ? `Installing ${waitingFor || job?.version}` : u.available ? `Homebase ${u.latest!.version} is available` : `Homebase ${u.current}`}</strong>
        <small>{u.checkedAt ? `Checked ${ago(Math.max(0, now - u.checkedAt))}` : u.autoCheck ? 'Not checked yet' : 'Automatic checks are off'}
          {u.latest && <> · latest <a href={u.latest.url} target="_blank" rel="noreferrer">{u.latest.version} <ArrowUpRight size={11} /></a></>}
          {u.error && <> · <span className="warn-text">{u.error}</span></>}</small>
      </div>{status}</div>
      {u.available && !updating && <>
        <button className="button primary" onClick={() => apply(u)} disabled={!!busy || !!u.blocked}><Download size={14} /> Update to {u.latest!.version}</button>
        {u.blocked && <div className="update-note"><AlertTriangle size={14} /><span>{u.blocked}</span></div>}
      </>}
      {updating && <div className="update-note info"><RefreshCw size={14} className="spin" /><span>Installing update… This page will reload automatically in under a minute.</span></div>}
      {job?.state === 'failed' && !updating && <div className="update-note"><AlertTriangle size={14} /><div><strong>{job.error || 'The update failed.'}</strong>{job.log && <pre>{job.log}</pre>}</div></div>}
      {u.available && u.latest?.notes && !updating && <details className="update-notes"><summary>What’s new in {u.latest.version}</summary><pre>{u.latest.notes}</pre></details>}
      {u.rootIntegration.installed && (u.rootIntegration.outdated.length
        ? <div className="update-note"><ShieldCheck size={14} /><div><strong>Server controls need a quick refresh</strong>
            <span>This update includes newer power and sleep controls. Refresh them now with your password.</span>
            <button className="button small primary" style={{marginTop: 6}} disabled={!token} onClick={() => setRefreshOpen(true)}><Lock size={13} /> Refresh with password</button></div></div>
        : <div className="update-ok"><Check size={13} /> Server controls are up to date</div>)}
    </div>
    <SetupPasswordDialog
      open={refreshOpen}
      action="power"
      user={user}
      token={token}
      onClose={() => setRefreshOpen(false)}
      onDone={() => {
        toast.success('Sleep & power scripts updated');
        void load();
      }}
    />
  </Panel>;
}
