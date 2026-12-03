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
    <DialogTitle>{isPower ? 'Enable admin & power controls' : 'Enable private phone access'}</DialogTitle>
    <DialogDescription asChild><div className="confirm-body">
      {isPower
        ? <p>Installs Homebase’s restricted admin helper so you can schedule sleep, control system services, check disk health, and restart or power off from the dashboard.</p>
        : <p>Turns on private Tailscale HTTPS access for this machine right now — no terminal commands or restart needed.</p>}
    </div></DialogDescription>
    <form className="dialog-form" onSubmit={submit}>
      <label htmlFor="setup-password">Password for <span className="mono">{user || 'this machine'}</span></label>
      <input ref={input} id="setup-password" type="password" autoComplete="current-password" autoFocus
        value={password} onChange={e => { setPassword(e.target.value); setError(''); }} disabled={busy}
        aria-invalid={!!error} aria-describedby="setup-password-help" />
      <p id="setup-password-help" className={error ? 'form-help form-error' : 'form-help'} aria-live="assertive">
        {error || (retryAfter ? `Too many wrong passwords. Try again in ${Math.ceil(retryAfter / 60)} min.` : null) || 'Your login password on this server. Checked once and never saved.'}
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
  return <Panel title="Setup & access" sub="Everything you need to control this machine and open it from your phone — no terminal required">
    <div className="feature-list">
      <div className="feature-row">
        <span className="feature-icon"><ShieldCheck size={16} /></span>
        <div>
          <strong>Admin &amp; power controls</strong>
          <small>{s.power.ready
            ? 'Sleep scheduling, system services, SMART health, and restart/power off are ready.'
            : powerOutdated
              ? 'Admin scripts need a quick refresh after your recent update.'
              : 'Enables sleep scheduling, system services, SMART health, and restart/power off.'}</small>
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
          <strong>Private phone access (Tailscale)</strong>
          <small>{s.tailscale.ready && s.tailscale.origin
            ? <>Active at <a href={s.tailscale.origin} target="_blank" rel="noreferrer">{s.tailscale.origin}</a> · <a href={`${s.tailscale.origin}/fleet`}>Open Fleet</a></>
            : s.tailscale.loggedIn
              ? `Ready to turn on at https://${s.tailscale.host}:${s.tailscale.port}`
              : s.tailscale.error || 'Sign in to Tailscale on this machine to open Homebase from your phone.'}</small>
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
        toast.success(dialog === 'power' ? 'Admin & power controls are ready' : `Phone access enabled at ${next.tailscale.origin}`);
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
    toast.success('Cached metric history cleared');
  }

  async function onClearAll() {
    setBusy(true);
    await clearAllOfflineData();
    await load();
    setBusy(false);
    toast.success('All cached snapshots and history cleared');
  }

  async function onChangeTtl(hours: number) {
    setBusy(true);
    await saveRetentionSettings({...stats!.settings, snapshotTtlHours: hours});
    await load();
    setBusy(false);
    toast.success(`Snapshot expiry set to ${hours >= 24 ? `${hours / 24}d` : `${hours}h`}`);
  }

  async function onChangeBudget(mb: number) {
    setBusy(true);
    await saveRetentionSettings({...stats!.settings, budgetBytes: mb * 1024 * 1024});
    await load();
    setBusy(false);
    toast.success(`Offline cache limit set to ${mb} MB`);
  }

  return <Panel title="Offline cache & PWA" sub="Sanitized read-only cache stored locally in this browser (no tokens, passwords, logs, or file trees)"
    action={<Pill on={stats.swActive}>{stats.swActive ? 'Offline ready' : 'Online only'}</Pill>}>
    <div className="feature-list">
      <div className="feature-row">
        <span className="feature-icon"><HardDrive size={16} /></span>
        <div style={{flex: 1}}>
          <strong>{bytes(stats.totalBytes)} used of {bytes(stats.budgetBytes)} limit ({pct}%)</strong>
          <small>App assets: {bytes(stats.assetBytes)} · Snapshots: {bytes(stats.snapshotBytes)} · History ({stats.rollupCount} buckets): {bytes(stats.rollupBytes)}</small>
          <small className="dim">Retains 1-min ({stats.settings.keep1mHours}h), 15-min ({stats.settings.keep15mDays}d), hourly ({stats.settings.keep1hDays}d), and daily ({stats.settings.keep1dDays}d) rollups. Oldest history prunes automatically.</small>
        </div>
      </div>
      <div className="feature-row" style={{flexWrap: 'wrap', gap: 10}}>
        <div style={{display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', flex: 1}}>
          <label style={{fontSize: 12.5, color: 'var(--text-2)', display: 'inline-flex', alignItems: 'center', gap: 6}}>
            Snapshot expiry
            <select className="button small" disabled={busy} value={stats.settings.snapshotTtlHours}
              onChange={e => void onChangeTtl(Number(e.target.value))}>
              <option value={12}>12 hours</option>
              <option value={24}>24 hours</option>
              <option value={72}>3 days</option>
              <option value={168}>7 days</option>
            </select>
          </label>
          <label style={{fontSize: 12.5, color: 'var(--text-2)', display: 'inline-flex', alignItems: 'center', gap: 6}}>
            Budget
            <select className="button small" disabled={busy} value={Math.round(stats.settings.budgetBytes / (1024 * 1024))}
              onChange={e => void onChangeBudget(Number(e.target.value))}>
              <option value={5}>5 MB</option>
              <option value={10}>10 MB</option>
              <option value={25}>25 MB</option>
            </select>
          </label>
        </div>
        <div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
          <button className="button small" disabled={busy || stats.rollupCount === 0} onClick={() => void onClearHistory()}>Clear history</button>
          <button className="button small danger-outline" disabled={busy || (stats.snapshotBytes === 0 && stats.rollupBytes === 0)} onClick={() => void onClearAll()}>
            <Trash2 size={13} /> Clear all data
          </button>
        </div>
      </div>
    </div>
  </Panel>;
}

/* ---------- FeaturesPanel ---------- */
const FINFO: Record<FeatureId, {name: string; icon: React.ElementType; where: string; enable: string}> = {
  docker: {name: 'Containers', icon: Box, where: 'Services → Containers, health summary on Overview', enable: 'Install Docker Engine and add your account to the docker group.'},
  tmux: {name: 'Tmux sessions', icon: Terminal, where: 'AI & terminals page, “Start in tmux” for agents', enable: 'Install tmux (sudo apt install tmux).'},
  ai: {name: 'AI services', icon: Zap, where: 'AI & terminals page, health summary on Overview', enable: 'Install Claude Code, Codex, Antigravity or Ollama.'},
  traffic: {name: 'Traffic', icon: BarChart3, where: 'Traffic page and security alerts', enable: 'Add your sites under "traffic.sites" in the config.'},
  energy: {name: 'Power monitor', icon: Plug, where: 'Power → Usage & cost, Power card on Overview', enable: 'Add a Tapo P110 / P110M / P115 plug under "energy.tapo" in the config.'},
  gpu: {name: 'GPU', icon: Gauge, where: 'GPU card and charts on Resources', enable: 'Appears by itself when an NVIDIA, AMD or Intel GPU is present.'},
};
export function FeaturesPanel({features}: {features?: Features}) {
  if (!features) return null;
  const ids = Object.keys(FINFO) as FeatureId[], hidden = ids.filter(id => !features[id]?.on).length;
  return <Panel title="Features on this machine" sub={hidden ? `${hidden} hidden because they don’t apply here` : 'Everything applies to this machine'}>
    <div className="feature-list">{ids.map(id => {
      const f = features[id], info = FINFO[id], Icon = info.icon;
      return f && <div key={id} className={`feature-row${f.on ? '' : ' off'}`}><span className="feature-icon"><Icon size={16} /></span>
        <div><strong>{info.name}</strong><small>{f.reason}{f.forced ? ` · ${f.on ? 'shown' : 'hidden'} by "features" in the config` : ''}</small>
          <small className="dim">{f.on ? info.where : f.forced ? `Remove "${id}" from "features" in the config to detect it again.` : info.enable}</small></div>
        <Pill on={f.on}>{f.on ? 'Shown' : 'Hidden'}</Pill></div>;
    })}</div>
    <p className="feature-foot">Detected automatically. To force one, add <code>{'"features": {"docker": false}'}</code> (or <code>true</code>) to <code>~/.config/homebase/config.json</code> and restart Homebase.</p>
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
    if (!(await ask({title: `Update to Homebase ${u.latest.version}?`, confirm: 'Update and restart', body: <>{u.method === 'git'
      ? <p>This copy runs from a git checkout: Homebase runs <code>git pull --ff-only</code> and <code>./install.sh --in-place</code>, then restarts. Your settings are kept.</p>
      : <p>Homebase downloads the release from <span className="mono">github.com/{u.repo}</span>, checks its SHA-256, installs it over the current version and restarts. Your settings are kept.</p>}
      <p>The dashboard is unavailable for a few seconds and reloads by itself.</p></>}))) return;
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
        {u.method === 'git' && !u.blocked && <small className="update-hint">Git checkout: updates with <code>git pull --ff-only</code>.</small>}
      </>}
      {updating && <div className="update-note info"><RefreshCw size={14} className="spin" /><span>Downloading, verifying and installing. The dashboard restarts and reloads by itself; this usually takes under a minute.</span></div>}
      {job?.state === 'failed' && !updating && <div className="update-note"><AlertTriangle size={14} /><div><strong>{job.error || 'The update failed.'}</strong>{job.log && <pre>{job.log}</pre>}</div></div>}
      {u.available && u.latest?.notes && !updating && <details className="update-notes"><summary>What’s new in {u.latest.version}</summary><pre>{u.latest.notes}</pre></details>}
      {u.rootIntegration.installed && (u.rootIntegration.outdated.length
        ? <div className="update-note"><ShieldCheck size={14} /><div><strong>Sleep &amp; power scripts need a refresh</strong>
            <span>Your update included newer power scripts ({u.rootIntegration.outdated.join(', ')}). Refresh them right here with your password.</span>
            <button className="button small primary" style={{marginTop: 6}} disabled={!token} onClick={() => setRefreshOpen(true)}><Lock size={13} /> Refresh with password</button></div></div>
        : <div className="update-ok"><Check size={13} /> Sleep &amp; power scripts match this version</div>)}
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
