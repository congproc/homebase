import {useCallback, useEffect, useRef, useState} from 'react';
import {AlertTriangle, ArrowUpRight, BarChart3, Box, Check, Copy, Download, Gauge, Plug, Power, RefreshCw, RotateCw, ShieldCheck, Terminal, Zap} from 'lucide-react';
import {toast} from 'sonner';
import {Dialog, DialogContent, DialogDescription, DialogTitle, useConfirm} from './components/ui';
import {Panel, Pill, Skeleton} from './components/panels';
import {ago, apiPost, copyText, getCached, setCached} from './lib/format';
import type {FeatureId, Features} from './lib/types';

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
    {!m.control && <button className="button small machine-setup" aria-label="Needs admin setup: copy the setup command" onClick={() => copyText(m.setupCommand, 'Setup command copied')}><Copy size={13} /> <span>Needs admin setup</span></button>}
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
export function UpdatePanel({token, now, autoStart = 0}: {token?: string; now: number; autoStart?: number}) {
  const ask = useConfirm();
  const [u, setU] = useState<UpdateState | null>(() => getCached<UpdateState>('/api/update')), [busy, setBusy] = useState<'check' | 'apply' | null>(null), [waitingFor, setWaitingFor] = useState<string | null>(null);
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
        ? <div className="update-note"><ShieldCheck size={14} /><div><strong>Sleep & power scripts need a refresh</strong>
            <span>The root-installed {u.rootIntegration.outdated.join(', ')} differ from this version. Run once (asks for your password):</span>
            <span className="update-cmd"><code>{u.rootIntegration.command}</code><button className="icon-button" aria-label="Copy command" onClick={() => copyText(u.rootIntegration.command!)}><Copy size={13} /></button></span></div></div>
        : <div className="update-ok"><Check size={13} /> Sleep & power scripts match this version</div>)}
    </div>
  </Panel>;
}
