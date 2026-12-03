import {useCallback, useEffect, useRef, useState} from 'react';
import {AlertTriangle, ArrowUpRight, BarChart3, Box, Check, Download, Gauge, Globe, HardDrive, Lock, Plug, Power, RefreshCw, RotateCw, ShieldCheck, Terminal, Trash2, Zap} from 'lucide-react';
import {toast} from 'sonner';
import {Dialog, DialogContent, DialogDescription, DialogTitle, useConfirm} from './components/ui';
import {Panel, Pill, Skeleton} from './components/panels';
import {ago, apiPost, bytes, getCached, setCached} from './lib/format';
import {clearAllOfflineData, clearOfflineHistory, getOfflineStats, saveRetentionSettings} from './lib/offline-store';
import type {OfflineStats} from './lib/offline-store';
import type {FeatureId, Features} from './lib/types';

type SetupState = {
  username: string;
  retryAfter: number;
  power: {installed: boolean; outdated: string[]; ready: boolean};
  tailscale: {installed: boolean; loggedIn: boolean; host: string | null; login: string | null; serveConfigured: boolean; origin: string | null; port: number; ready: boolean; error: string | null};
  fleet: {origins: string[]; endpoint: string | null; pairingUrl: string | null};
};

let cachedHostId: string | null = null;
async function getHostId(): Promise<string> {
  if (cachedHostId) return cachedHostId;
  const r = await fetch('/api/v1/identity', {cache: 'no-store'});
  if (!r.ok) throw Error('Could not verify host identity');
  const j = await r.json() as {hostId?: string};
  if (!j.hostId) throw Error('Host identity unavailable');
  cachedHostId = j.hostId;
  return j.hostId;
}

async function runSetupAction(token: string, action: 'power' | 'tailscale', password: string): Promise<SetupState> {
  const hostId = await getHostId();
  const r = await fetch('/api/v1/setup', {
    method: 'POST',
    cache: 'no-store',
    headers: {'Content-Type': 'application/json', 'X-Server-Token': token, 'X-Homebase-Host': hostId},
    body: JSON.stringify({action, password}),
  });
  const j = await r.json().catch(() => null) as {data?: SetupState; error?: {message?: string}} | null;
  if (!r.ok || !j?.data) throw Error(j?.error?.message || `Setup failed (HTTP ${r.status})`);
  return j.data;
}

function SetupPasswordDialog({open, action, user, retryAfter = 0, token, onClose, onDone}: {
  open: boolean;
  action: 'power' | 'tailscale';
  user?: string;
  retryAfter?: number;
  token?: string;
  onClose: () => void;
  onDone: (next: SetupState) => void;
}) {
  const [password, setPassword] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) { setPassword(''); setError(''); } }, [open, action]);
  useEffect(() => { if (error && !busy) input.current?.focus(); }, [error, busy]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !password) return;
    setBusy(true); setError('');
    try {
      const next = await runSetupAction(token, action, password);
      setPassword('');
      onDone(next);
      onClose();
    } catch (err) {
      setPassword('');
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const isPower = action === 'power';
  return <Dialog open={open} onOpenChange={o => { if (!o && !busy) onClose(); }}><DialogContent>
    <DialogTitle>{isPower ? 'Enable server controls' : 'Enable private phone access'}</DialogTitle>
    <DialogDescription asChild><div className="confirm-body">
      {isPower
        ? <p>Lets Homebase manage sleep schedules, restart services, check drive health, and restart or shut down this computer.</p>
        : <p>Turns on private phone access over Tailscale right now — no terminal commands or restart needed.</p>}
    </div></DialogDescription>
    <form className="dialog-form" onSubmit={submit}>
      <label htmlFor="setup-password">Password for <span className="mono">{user || 'this computer'}</span></label>
      <input ref={input} id="setup-password" type="password" autoComplete="current-password" autoFocus
        value={password} onChange={e => { setPassword(e.target.value); setError(''); }} disabled={busy}
        aria-invalid={!!error} aria-describedby="setup-password-help" />
      <p id="setup-password-help" className={error ? 'form-help form-error' : 'form-help'} aria-live="assertive">
        {error || (retryAfter ? `Too many wrong passwords. Try again in ${Math.ceil(retryAfter / 60)} min.` : null) || 'Your login password on this computer. Checked once and never saved.'}
      </p>
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="button primary" disabled={busy || !password}>
          {busy ? 'Setting up…' : isPower ? 'Enable controls' : 'Enable phone access'}
        </button>
      </div>
    </form>
  </DialogContent></Dialog>;
}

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
        <div style={{flex: 1}}>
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
    <details className="details-box">
      <summary>Advanced: manually show or hide features</summary>
      <p className="feature-foot">Features are detected automatically. To override one, add <code>{'"features": {"docker": false}'}</code> (or <code>true</code>) to <code>~/.config/homebase/config.json</code> and restart Homebase.</p>
    </details>
  </Panel>;
}

/* ---------- MachinePower ---------- */
type Machine = {control: boolean; setupCommand: string; retryAfter: number};
type MAction = 'reboot' | 'poweroff';
const MCOPY: Record<MAction, {title: string; verb: string; busy: string}> = {
  reboot: {title: 'Restart the server?', verb: 'Restart', busy: 'Restarting…'},
  poweroff: {title: 'Power off the server?', verb: 'Power off', busy: 'Powering off…'},
};
export function MachinePower({token, hostname, user}: {token?: string; hostname?: string; user?: string}) {
  const [m, setM] = useState<Machine | null>(() => getCached<Machine>('/api/machine'));
  const [action, setAction] = useState<MAction | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [password, setPassword] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null), input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (error && !busy) input.current?.focus(); }, [error, busy]);
  useEffect(() => { let live = true; fetch('/api/machine').then(r => r.ok ? r.json() : null).then(v => { if (live && v) setM(setCached('/api/machine', v as Machine)); }).catch(() => {}); return () => { live = false; }; }, []);
  if (!m) return null;
  const open = (a: MAction, e: React.MouseEvent<HTMLButtonElement>) => { opener.current = e.currentTarget; setAction(a); setPassword(''); setError(''); };
  const close = () => { if (!busy) { setAction(null); setPassword(''); } };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); if (!token || !action || !password) return;
    setBusy(true); setError('');
    try {
      const r = await apiPost<{output?: string}>('/api/machine', token, {action, password});
      setPassword(''); setAction(null); toast.success(r.output || 'Done', {duration: 15000});
    } catch (err) { setPassword(''); setError((err as Error).message); } finally { setBusy(false); }
  };
  const disabled = !token || !m.control, title = m.control ? undefined : 'Needs the updated admin setup', c = action ? MCOPY[action] : null;
  return <div className="machine-power">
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
        setM(prev => prev ? setCached('/api/machine', {...prev, control: true}) : prev);
        toast.success('Admin & power controls are ready');
      }}
    />
    <Dialog open={!!action} onOpenChange={o => !o && close()}><DialogContent onCloseAutoFocus={e => { e.preventDefault(); opener.current?.focus(); }}>
      <DialogTitle>{c?.title}</DialogTitle>
      <DialogDescription asChild><div className="confirm-body">{action === 'reboot'
        ? <p><strong>{hostname || 'The server'}</strong> restarts. Containers, tmux sessions, coding agents and unsaved work stop; services set to start at boot come back on their own. The dashboard is unreachable for a minute or two.</p>
        : <p><strong>{hostname || 'The server'}</strong> shuts down completely. <strong>It will not turn on again by itself</strong> (no scheduled wake): someone has to press the power button or use Wake-on-LAN. You lose access to it from here until then.</p>}</div></DialogDescription>
      <form className="dialog-form" onSubmit={submit}>
        <label htmlFor="machine-password">Password for <span className="mono">{user || 'the server account'}</span></label>
        <input ref={input} id="machine-password" type="password" autoComplete="current-password" autoFocus value={password} onChange={e => { setPassword(e.target.value); setError(''); }} disabled={busy} aria-invalid={!!error} aria-describedby="machine-password-help" />
        <p id="machine-password-help" className={error ? 'form-help form-error' : 'form-help'} aria-live="assertive">
          {error || (m.retryAfter ? `Too many wrong passwords. Try again in ${Math.ceil(m.retryAfter / 60)} min.` : null) || 'The login password of the account Homebase runs as on the server. It is checked on the server and never stored.'}</p>
        <div className="dialog-actions"><button type="button" className="button" onClick={close} disabled={busy}>Cancel</button>
          <button className="button destructive" disabled={busy || !password}>{action === 'reboot' ? <RotateCw size={14} className={busy ? 'spin' : ''} /> : <Power size={14} />} {busy ? c?.busy : c?.verb}</button></div>
      </form>
    </DialogContent></Dialog>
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
