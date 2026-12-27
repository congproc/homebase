import {memo, useEffect, useMemo, useState} from 'react';
import {
  Activity, AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, ArrowUpRight, Box, Check, ChevronRight, Clock, Cpu, ExternalLink, Gauge,
  Globe, HardDrive, Layers, MemoryStick, Network, Play, Plug, Plus, Power, RefreshCw, Search, Square, Terminal, Trash2, WifiOff, X,
} from 'lucide-react';
import {AntigravityIcon, ClaudeIcon, CodexIcon, Num, OllamaIcon, SetupCommand, Table, TableBody, TableCell, TableHead, TableHeader, TableRow} from './ui';
import {AreaChart, Ring, Sparkline} from './charts';
import {ago, bytes, clock, diskHealth, elapsed, energy, featureOn, getCached, health, levelColor, levelFor, money, parseContainerPorts, rate, setCached, watts, workloadLabel} from '../lib/format';
import type {Agent, Container, Proc, Status} from '../lib/types';

const pct1 = (v: number) => String(Math.round(v * 10) / 10);
const Busy = ({on, size = 14, children}: {on: boolean; size?: number; children: React.ReactNode}) => on ? <RefreshCw size={size} className="spin" /> : <>{children}</>;

/* ---------- primitives ---------- */
export const Panel = ({title, sub, action, className = '', children}: {title: string; sub?: React.ReactNode; action?: React.ReactNode; className?: string; children: React.ReactNode}) => (
  <section className={`panel ${className}`}><div className="panel-heading"><div><h2>{title}</h2>{sub && <p>{sub}</p>}</div>{action}</div>{children}</section>
);
export const ViewAll = ({onClick}: {onClick: () => void}) => <button className="text-button" onClick={onClick}>View all <ChevronRight size={14} /></button>;
export const Empty = ({icon: Icon, title, children, compact}: {icon: React.ElementType; title: string; children?: React.ReactNode; compact?: boolean}) => (
  <div className={`empty${compact ? ' compact' : ''}`}><span className="empty-icon"><Icon size={compact ? 15 : 20} /></span><div><strong>{title}</strong>{children && <span>{children}</span>}</div></div>
);
export const Pill = ({on, children}: {on: boolean; children: React.ReactNode}) => <span className={`status ${on ? 'green' : 'muted'}`}><i />{children}</span>;
export const Skeleton = ({h = 16, w = '100%'}: {h?: number; w?: number | string}) => <span className="skeleton" style={{height: h, width: w}} />;

/* ---------- overview: stats ---------- */
export const StatCards = memo(function StatCards({d, go}: {d: Status | null; go?: (page: string) => void}) {
  const hist = d?.history || [], times = hist.map(p => p.at);
  const gpu = d?.gpu?.available && featureOn(d.features, 'gpu') ? d.gpu.items : [];
  const power = !!d?.energy?.configured && featureOn(d.features, 'energy');
  const g0 = gpu[0], gpuUtil = g0?.utilization ?? 0;
  const gpuL = levelFor(gpuUtil, 85, 97), cpuL = levelFor(d?.cpu ?? 0), memL = levelFor(d?.memory.percent ?? 0, 80, 92), diskL = levelFor(d?.disk?.percent ?? 0, 80, 92);
  const wl = workloadLabel(d);
  const netMax = Math.max(1024, ...hist.map(p => Math.max(p.download, p.upload))) * 1.2;
  return (
    <div className={`stats${gpu.length ? ' has-gpu' : ''}${power ? ' has-power' : ''}`}>
      <div className="stat">
        <div className="stat-label"><span><Cpu size={15} />CPU</span>{d && <Ring value={d.cpu} color={levelColor[cpuL]} size={38} />}</div>
        <div className="stat-value">{d ? <><Num value={d.cpu} format={pct1} /><small>%</small></> : <Skeleton h={30} w={90} />}</div>
        <div className="stat-sub" title={d ? `${d.cores} cores · load average ${d.load[0].toFixed(2)}` : undefined}>{d ? `${wl.text} workload` : 'Connecting…'}</div>
        <Sparkline times={times} values={hist.map(p => p.cpu)} color="var(--lime)" max={Math.max(10, ...hist.map(p => p.cpu)) * 1.3} />
      </div>
      <div className="stat">
        <div className="stat-label"><span><MemoryStick size={15} />Memory</span>{d && <Ring value={d.memory.percent} color={levelColor[memL] === 'var(--lime)' ? 'var(--violet)' : levelColor[memL]} size={38} />}</div>
        <div className="stat-value">{d ? <Num value={d.memory.used} format={bytes} /> : <Skeleton h={30} w={110} />}</div>
        <div className="stat-sub">{d ? `of ${bytes(d.memory.total)} · ${d.memory.percent}% used` : 'Connecting…'}</div>
        <Sparkline times={times} values={hist.map(p => p.memory)} color="var(--violet)" max={100} />
      </div>
      {g0 && <div className="stat">
        <div className="stat-label"><span><Gauge size={15} />GPU{gpu.length > 1 && <small className="dim">+{gpu.length - 1}</small>}</span>{g0.utilization != null && <Ring value={gpuUtil} color={levelColor[gpuL] === 'var(--lime)' ? 'var(--pink)' : levelColor[gpuL]} size={38} />}</div>
        <div className="stat-value">{g0.utilization != null ? <><Num value={gpuUtil} format={v => String(Math.round(v))} /><small>%</small></> : '—'}</div>
        <div className="stat-sub" title={g0.name}>{[g0.memory ? `${bytes(g0.memory.used)} memory` : g0.kind === 'integrated' ? 'Shared memory' : g0.name, g0.temperature != null && `${g0.temperature}°C`, g0.power != null && `${Math.round(g0.power)} W`].filter(Boolean).join(' · ')}</div>
        <Sparkline times={times} values={hist.map(p => p.gpu ?? 0)} color="var(--pink)" max={100} />
      </div>}
      <div className="stat">
        <div className="stat-label"><span><HardDrive size={15} />Storage</span>{d?.disk && <Ring value={d.disk.percent} color={levelColor[diskL] === 'var(--lime)' ? 'var(--amber)' : levelColor[diskL]} size={38} />}</div>
        <div className="stat-value">{d?.disk ? <Num value={d.disk.used} format={bytes} /> : d ? '—' : <Skeleton h={30} w={110} />}</div>
        <div className="stat-sub">{d?.disk ? `${bytes(d.disk.total - d.disk.used)} free of ${bytes(d.disk.total)}` : 'Main drive'}</div>
        <div className="meter"><span style={{width: `${d?.disk?.percent || 0}%`, background: diskL === 'ok' ? 'var(--amber)' : levelColor[diskL]}} /></div>
        <div className="meter-legend"><span>{d?.disk?.percent ?? 0}% used</span><span title="Mounted at /">Main drive</span></div>
      </div>
      <div className="stat">
        <div className="stat-label"><span><Network size={15} />Network</span></div>
        <div className="stat-value net-value">{d ? <><ArrowDown size={16} className="sky" /><Num value={d.network.download} format={rate} /></> : <Skeleton h={30} w={120} />}</div>
        <div className="stat-sub">{d ? <><ArrowUp size={12} className="pink" /> <Num value={d.network.upload} format={rate} /> upload</> : 'Connecting…'}</div>
        <div className="spark-stack">
          <Sparkline times={times} values={hist.map(p => p.download)} color="var(--sky)" max={netMax} />
          <Sparkline times={times} values={hist.map(p => p.upload)} color="var(--pink)" max={netMax} />
        </div>
      </div>
      {power && d && (() => {
        const e = d.energy!, pts = hist.filter(p => p.power != null);
        const monthly = e.monthlyCost != null ? `≈ ${money(e.monthlyCost, e.currency)}/mo${e.costBasis === 'always-on' ? ' 24/7' : ''}` : null;
        const warn = e.available && (e.device?.overheated || (e.device?.protection.length ?? 0) > 0);
        return <button type="button" className="stat stat-link" onClick={() => go?.('power/usage')} title="Open Power → Usage & cost for history and cost">
          <div className="stat-label"><span><Plug size={15} />Power</span>{!e.available ? <span className="status muted"><i />Offline</span> : warn ? <span className="status warn"><i />Check plug</span> : null}</div>
          <div className="stat-value">{e.available && e.watts != null ? <><Num value={e.watts} format={v => watts(v).replace(' W', '')} /><small>W</small></> : '—'}</div>
          <div className="stat-sub">{e.available ? `${energy(e.today ?? 0)} today${monthly ? ` · ${monthly}` : ''}` : e.error || 'Plug unreachable'}</div>
          <Sparkline times={pts.map(p => p.at)} values={pts.map(p => p.power as number)} color="var(--amber)" max={Math.max(10, ...pts.map(p => p.power as number)) * 1.3} />
        </button>;
      })()}
    </div>
  );
});

/* ---------- activity & health ---------- */
const METRICS = {cpu: 'CPU', memory: 'Memory', network: 'Network', gpu: 'GPU'} as const;
export const ActivityPanel = memo(function ActivityPanel({d}: {d: Status | null}) {
  const [chosen, setMetric] = useState<keyof typeof METRICS>('cpu');
  const hasGpu = !!d?.gpu?.available, metric = chosen === 'gpu' && !hasGpu ? 'cpu' : chosen;
  const tabs = (Object.keys(METRICS) as (keyof typeof METRICS)[]).filter(m => m !== 'gpu' || hasGpu);
  const hist = d?.history || [], times = hist.map(p => p.at);
  const series = metric === 'network'
    ? [{label: 'Download', color: 'var(--sky)', values: hist.map(p => p.download)}, {label: 'Upload', color: 'var(--pink)', values: hist.map(p => p.upload)}]
    : metric === 'gpu' ? [{label: 'GPU', color: 'var(--pink)', values: hist.map(p => p.gpu ?? 0)}, ...(hist.some(p => p.vram != null) ? [{label: 'VRAM', color: 'var(--amber)', values: hist.map(p => p.vram ?? 0)}] : [])]
    : [{label: METRICS[metric], color: metric === 'cpu' ? 'var(--lime)' : 'var(--violet)', values: hist.map(p => p[metric])}];
  const main = series[0].values, avg = main.length ? main.reduce((a, b) => a + b, 0) / main.length : 0, peak = main.length ? Math.max(...main) : 0;
  const fmt = metric === 'network' ? rate : (v: number) => `${Math.round(v)}%`;
  const mins = hist.length > 1 ? Math.round((hist.at(-1)!.at - hist[0].at) / 60000) : 0;
  return <Panel title="Live activity" sub={hist.length > 1 ? `Updated every 5 seconds · last ${mins || '<1'} min` : 'Updated every 5 seconds'} className="usage-panel"
    action={<div className="segmented" role="tablist">{tabs.map(m => <button key={m} role="tab" aria-selected={metric === m} className={metric === m ? 'selected' : ''} onClick={() => setMetric(m)}>{METRICS[m]}</button>)}</div>}>
    <div className="chart-summary">
      {[['Current', main.at(-1)], ['Average', avg], ['Peak', peak]].map(([l, v]) => <div key={l as string}><small>{l}</small><strong>{main.length ? <Num value={v as number} format={fmt} /> : '—'}</strong></div>)}
      <div className="chart-legend">{series.map(s => <span key={s.label}><i style={{background: s.color}} />{s.label}</span>)}</div>
    </div>
    <AreaChart series={series} times={times} max={metric === 'network' ? undefined : 100} floor={1024} format={fmt} />
  </Panel>;
});

export const HealthPanel = memo(function HealthPanel({d, error, go}: {d: Status | null; error: string; go: (p: string) => void}) {
  const h = health(d, error), wl = workloadLabel(d), cs = d?.containers.items || [], running = cs.filter(c => c.State === 'running').length;
  const on = (f: 'docker' | 'tmux' | 'ai') => featureOn(d?.features, f);
  const ollama = on('ai') && (!d || d.ollamaOnline || d.agents.some(a => a.name === 'ollama' && a.installed));
  const Icon = h.level === 'ok' ? Check : h.level === 'offline' ? WifiOff : h.level === 'pending' ? RefreshCw : AlertTriangle;
  const wlCls = wl.level === 'critical' ? 'red' : wl.level === 'warn' ? 'amber' : wl.level === 'ok' ? 'lime' : 'dim';
  return <Panel title="Health check" className="system-panel" action={<Activity size={16} className="dim" />}>
    <div className={`health-status level-${h.level}`}><span className="health-ring"><Icon size={20} /></span>
      <div><strong>{h.title}</strong><small>{h.reasons.length ? h.reasons.join(' · ') : d ? `${d.hostname} is running smoothly` : 'Connecting…'}</small></div></div>
    <button className="health-row link" onClick={() => go('Resources')} title={d ? `1 / 5 / 15 min load average: ${d.load.map(v => v.toFixed(2)).join(' / ')}` : undefined}><span>Workload</span><span className={wlCls}>{wl.text}</span></button>
    {on('docker') && <button className="health-row link" onClick={() => go('services/containers')}><span>Containers</span><strong>{running} <span className="dim">/ {cs.length} running</span></strong></button>}
    {on('tmux') && <button className="health-row link" onClick={() => go('ai')}><span>Terminal workspaces</span><strong>{d?.sessions.items.length ?? '—'}</strong></button>}
    {!!d?.disks?.items.length && (() => {
      const lvls = d.disks.items.map(x => diskHealth(x).level), bad = lvls.filter(l => l !== 'ok').length, hot = Math.max(...d.disks.items.map(x => x.temperature ?? -Infinity));
      return <button className="health-row link" onClick={() => go('Storage')}><span>Drives</span>
        <span className={bad ? (lvls.includes('critical') ? 'red' : 'amber') : 'lime'}>{bad ? `${bad} need${bad === 1 ? 's' : ''} attention` : `${d.disks.items.length} healthy`}{Number.isFinite(hot) ? <span className="dim"> · {Math.round(hot)}°C</span> : null}</span></button>;
    })()}
    {on('ai') && d && (() => { const live = d.agents.filter(a => a.name !== 'ollama' && a.processes?.length).length; return <button className="health-row link" onClick={() => go('ai')}><span>AI coding tools</span><span className={live ? 'lime' : 'dim'}>{live ? `${live} active` : 'Idle'}</span></button>; })()}
    {on('ai') && !!d?.aiLimits?.length && (() => {
      const hot = d.aiLimits.filter(a => a.level !== 'ok'), crit = hot.some(a => a.level === 'critical'), peak = [...d.aiLimits].sort((a, b) => b.maxPercent - a.maxPercent)[0];
      return <button className="health-row link" onClick={() => go('ai')}><span>AI usage limits</span><span className={crit ? 'red' : hot.length ? 'amber' : 'lime'}>
        {hot.length ? `${hot.length} ${crit ? 'near limit' : 'high'} · ${agentTitle(peak.agent)} ${Math.round(peak.maxPercent)}%` : `Good · highest ${Math.round(peak.maxPercent)}%`}</span></button>;
    })()}
    {ollama && <button className="health-row link" onClick={() => go('ai')}><span>Local AI (Ollama)</span><span className={d?.ollamaOnline ? 'lime' : 'dim'}>{d?.ollamaOnline ? `Ready · ${d.models.length} ${d.models.length === 1 ? 'model' : 'models'}` : 'Off'}</span></button>}
  </Panel>;
});

/* ---------- containers & tmux ---------- */
const SearchBox = ({value, onChange, placeholder}: {value: string; onChange: (v: string) => void; placeholder: string}) => (
  <label className="search-box"><Search size={14} /><input value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
    {value && <button type="button" aria-label="Clear filter" onClick={() => onChange('')}><X size={13} /></button>}</label>
);

type TailnetMeta = {tailnetHost?: string | null; tailscaleRoutes?: {url: string; port: number | null; public?: boolean}[]};

function ContainerPortLinks({portsRaw, running, tailnet}: {portsRaw?: string; running: boolean; tailnet: TailnetMeta | null}) {
  const parsed = parseContainerPorts(portsRaw);
  if (!parsed.length) return <span className="dim">{portsRaw || '—'}</span>;
  const host = typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1';
  const onTailnet = host.endsWith('.ts.net');
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  const tailnetHost = tailnet?.tailnetHost || (onTailnet ? host : null);
  const routes = tailnet?.tailscaleRoutes || [];
  return <span className="container-ports">{parsed.map(p => {
    const route = routes.find(r => r.port === p.hostPort);
    const localHref = p.proto === 'tcp'
      ? `http://${!isLoopback && !onTailnet && !p.localOnly ? host : '127.0.0.1'}:${p.hostPort}`
      : undefined;
    const tailnetHref = route?.url || (p.proto === 'tcp' && !p.localOnly && tailnetHost ? `http://${tailnetHost}:${p.hostPort}` : undefined);
    const portLabel = `:${p.hostPort}`;
    if (!running || p.proto !== 'tcp') {
      return <span key={`${p.hostPort}/${p.proto}`} className="svc-port-tag mono" title={`${p.hostPort}->${p.containerPort}/${p.proto}`}>{portLabel}</span>;
    }
    if (onTailnet) {
      return <span key={`${p.hostPort}/${p.proto}`} className="container-port-pair">
        {tailnetHref
          ? <a href={tailnetHref} target="_blank" rel="noreferrer" className="button small svc-link tailnet" title={tailnetHref}><Globe size={11} /><span className="mono">{portLabel}</span><ArrowUpRight size={11} /></a>
          : <span className="svc-port-tag mono" title={`Local only (${localHref})`}>{portLabel}</span>}
      </span>;
    }
    return <span key={`${p.hostPort}/${p.proto}`} className="container-port-pair">
      {localHref && <a href={localHref} target="_blank" rel="noreferrer" className="button small svc-link" title={localHref}><span className="mono">{portLabel}</span><ArrowUpRight size={11} /></a>}
      {tailnetHref && <a href={tailnetHref} target="_blank" rel="noreferrer" className="button small svc-link tailnet" title={tailnetHref}><Globe size={11} /><span>Tailnet</span><ArrowUpRight size={11} /></a>}
    </span>;
  })}</span>;
}

export const ContainersPanel = memo(function ContainersPanel({d, busy, pending, onAction, onConfirm, full, go}: {
  d: Status | null; busy: boolean; pending?: string | null; full?: boolean; go?: () => void;
  onAction: (id: string, act: string) => void; onConfirm: (c: Container, act: 'stop' | 'restart') => void;
}) {
  const [q, setQ] = useState(''), all = d?.containers.items || [];
  const [tailnet, setTailnet] = useState<TailnetMeta | null>(() => getCached<TailnetMeta>('/api/power'));
  useEffect(() => {
    if (!full) return;
    let live = true;
    fetch('/api/power').then(r => r.ok ? r.json() : null).then(v => { if (live && v) setTailnet(setCached('/api/power', v as TailnetMeta)); }).catch(() => {});
    return () => { live = false; };
  }, [full]);
  const items = all.filter(c => !q || `${c.Names} ${c.Image}`.toLowerCase().includes(q.toLowerCase())), running = all.filter(c => c.State === 'running').length;
  return <Panel title="Containers" sub={`${running} running · ${all.length - running} stopped`} action={full ? all.length > 0 && <SearchBox value={q} onChange={setQ} placeholder="Filter containers" /> : go && <ViewAll onClick={go} />}>
    {!all.length ? <Empty compact={!full} icon={Box} title={!d ? 'Connecting…' : d.containers.available ? 'No containers yet' : 'Docker unavailable'}>{d?.containers.available ? 'Containers on this host will appear here.' : d?.containers.error || 'Waiting for the local agent…'}</Empty>
      : !items.length ? <Empty icon={Search} title="No matches">Nothing matches “{q}”.</Empty>
      : <Table className="containers-table"><TableHeader><TableRow><TableHead>Name / image</TableHead><TableHead>Status</TableHead><TableHead className="hide-sm">Uptime</TableHead>{full && <TableHead className="hide-sm">Ports &amp; links</TableHead>}<TableHead className="right">Actions</TableHead></TableRow></TableHeader>
          <TableBody>{items.map(c => <TableRow key={c.ID}>
            <TableCell className="ct-name"><div className="resource-name"><span className="resource-icon"><Box size={16} /></span><div><strong>{c.Names}</strong><small>{c.Image}</small>{full && c.Ports && <div className="container-ports-sm"><ContainerPortLinks portsRaw={c.Ports} running={c.State === 'running'} tailnet={tailnet} /></div>}</div></div></TableCell>
            <TableCell className="ct-status"><Pill on={c.State === 'running'}>{c.State}</Pill></TableCell>
            <TableCell className="mono dim hide-sm">{c.Status}</TableCell>
            {full && <TableCell className="hide-sm ports"><ContainerPortLinks portsRaw={c.Ports} running={c.State === 'running'} tailnet={tailnet} /></TableCell>}
            <TableCell className="ct-actions"><div className="row-actions">
              <button title="View logs" aria-label={`View ${c.Names} logs`} disabled={busy} onClick={() => onAction(c.ID, 'logs')}><Busy on={pending === `docker:${c.ID}:logs`}><Terminal size={15} /></Busy></button>
              {c.State === 'running' ? <>
                <button title="Restart" aria-label={`Restart ${c.Names}`} disabled={busy} onClick={() => onConfirm(c, 'restart')}><RefreshCw size={14} className={pending === `docker:${c.ID}:restart` ? 'spin' : ''} /></button>
                <button title="Stop" className="danger" aria-label={`Stop ${c.Names}`} disabled={busy} onClick={() => onConfirm(c, 'stop')}><Busy on={pending === `docker:${c.ID}:stop`} size={13}><Square size={13} /></Busy></button>
              </> : <button title="Start" aria-label={`Start ${c.Names}`} disabled={busy} onClick={() => onAction(c.ID, 'start')}><Busy on={pending === `docker:${c.ID}:start`}><Play size={15} /></Busy></button>}
            </div></TableCell>
          </TableRow>)}</TableBody></Table>}
  </Panel>;
});

export const TmuxPanel = memo(function TmuxPanel({d, now, busy, pending, onOpen, onCreate, onKill, go}: {d: Status | null; now: number; busy: boolean; pending?: string | null; onOpen: (name: string) => void; onCreate: () => void; onKill: (name: string) => void; go?: () => void}) {
  const sessions = d?.sessions.items || [];
  return <Panel title="Terminal workspaces" sub={`${sessions.length} background ${sessions.length === 1 ? 'workspace' : 'workspaces'}`} action={go && <ViewAll onClick={go} />}>
    <div className="session-list">
      {!sessions.length ? <Empty compact={!!go} icon={Terminal} title="No active workspaces">Create a workspace that keeps running even after you close your terminal.</Empty>
        : sessions.map(s => <div className="session" key={s.name}>
            <button className="session-open" onClick={() => onOpen(s.name)} disabled={busy} aria-label={`Preview ${s.name}`}>
              <span className="terminal-icon"><Terminal size={16} /></span>
              <div><strong>{s.name}</strong><small>{s.windows} {s.windows === 1 ? 'tab' : 'tabs'} · up {elapsed(now / 1000 - s.created)}<span className={`show-sm${s.attached ? ' lime' : ''}`}> · {s.attached ? 'open' : 'in background'}</span></small></div>
              <span className="hide-sm"><Pill on={!!s.attached}>{s.attached ? 'Open' : 'Background'}</Pill></span>
            </button>
            <div className="row-actions">
              <button title="Close workspace" className="danger" aria-label={`Close ${s.name}`} disabled={busy} onClick={() => onKill(s.name)}><Busy on={pending === `tmux:${s.name}:kill`}><Trash2 size={14} /></Busy></button>
              <button title="Preview" aria-label={`Preview ${s.name}`} disabled={busy} onClick={() => onOpen(s.name)}><Busy on={pending === `tmux:${s.name}:capture`}><ChevronRight size={15} /></Busy></button>
            </div>
          </div>)}
      <button className="add-session" onClick={onCreate}><Plus size={15} /> New workspace</button>
    </div>
  </Panel>;
});

/* ---------- AI, GPU, Models, Host, Processes, Events ---------- */
type AgentMeta = {title: string; cls: string; icon: React.ReactNode; tagline: string; install?: string; installUrl?: string; service?: boolean};
export const AGENT_META: Record<string, AgentMeta> = {
  claude: {title: 'Claude Code', cls: 'logo-claude', icon: <ClaudeIcon />, tagline: 'Anthropic coding agent', install: 'curl -fsSL https://claude.ai/install.sh | bash'},
  codex: {title: 'Codex', cls: 'logo-codex', icon: <CodexIcon />, tagline: 'OpenAI coding agent', install: 'npm install -g @openai/codex'},
  antigravity: {title: 'Antigravity', cls: 'logo-antigravity', icon: <AntigravityIcon />, tagline: 'Google agentic coding CLI', installUrl: 'https://antigravity.google/download'},
  ollama: {title: 'Ollama', cls: 'logo-ollama', icon: <OllamaIcon />, tagline: 'Local model runtime', install: 'curl -fsSL https://ollama.com/install.sh | sh', service: true},
};
export const agentTitle = (name: string) => AGENT_META[name]?.title || name;
export type AgentAction = (name: string, action: 'start' | 'stop' | 'restart', pid?: number) => void;
const InstallHint = ({meta, label}: {meta: AgentMeta; label?: boolean}) =>
  meta.install ? <SetupCommand hint={label ? meta.title : undefined} command={meta.install} small msg="Install command copied" />
  : meta.installUrl ? <div className="setup-command">{label && <span className="control-hint">{meta.title}</span>}<a className="install-link" href={meta.installUrl} target="_blank" rel="noreferrer noopener">{meta.installUrl.replace(/^https:\/\//, '')} <ExternalLink size={12} /></a></div> : null;

export const AiPanel = memo(function AiPanel({d, detailed, busy, pending, onAgent}: {d: Status | null; detailed?: boolean; busy: boolean; pending?: string | null; onAgent: AgentAction}) {
  const all = d?.agents || Object.keys(AGENT_META).map(name => ({name}) as Agent);
  const isMissing = (a: Agent) => !!d && a.installed === false && !a.processes?.length && !(AGENT_META[a.name]?.service && d.ollamaOnline);
  const agents = all.filter(a => !isMissing(a)), absent = all.filter(isMissing);
  const running = agents.filter(a => a.processes?.length || (AGENT_META[a.name]?.service && d?.ollamaOnline)).length, tmux = featureOn(d?.features, 'tmux');
  return <Panel title="AI tools" sub={d ? `${running} of ${agents.length} running` : 'AI coding tools and local models on this computer'}>
    <div className={`agents count-${agents.length}`}>{agents.map(a => {
      const meta = AGENT_META[a.name] || {title: a.name, cls: '', icon: <Layers size={20} />, tagline: ''}, procs = a.processes || [];
      const live = procs.length > 0 || (!!meta.service && !!d?.ollamaOnline), missing = !!d && a.installed === false && !live;
      const state = !d ? 'pending' : live ? 'live' : missing ? 'missing' : 'idle', label = {pending: 'Connecting', live: 'Running', missing: 'Not installed', idle: 'Idle'}[state];
      const is = (act: string) => pending === `agent:${a.name}:${act}`;
      return <div className={`agent ${state}`} key={a.name}>
        <div className="agent-top"><span className={`agent-logo ${meta.cls}`}>{meta.icon}<i className={`agent-dot ${state}`} title={label} /></span><div><h3>{meta.title}</h3><p>{meta.tagline}</p></div><Pill on={live}>{label}</Pill></div>
        {missing ? <div className="agent-install"><small>Not installed on this computer. {meta.install ? 'Install with:' : 'Download from:'}</small><InstallHint meta={meta} /></div>
          : <div className="agent-metrics">
              <div title={meta.service ? 'Models loaded in memory' : undefined}><small>{meta.service ? 'Models' : 'Processes'}</small><strong>{meta.service ? d?.models.length ?? 0 : procs.length}</strong></div>
              <div><small>CPU</small><strong>{procs.length ? `${pct1(procs.reduce((n, p) => n + p.cpu, 0))}%` : '—'}</strong></div>
              <div><small>Memory</small><strong>{procs.length ? `${pct1(procs.reduce((n, p) => n + p.memory, 0))}%` : '—'}</strong></div>
              <div title="Longest-running process"><small>Running for</small><strong>{procs.length ? elapsed(Math.max(...procs.map(p => p.elapsed))) : '—'}</strong></div>
            </div>}
        {d && !missing && <div className="agent-actions">{meta.service
          ? (live ? <><button className="button small" disabled={busy} onClick={() => onAgent(a.name, 'restart')}><RefreshCw size={13} className={is('restart') ? 'spin' : ''} /> Restart</button>
              <button className="button small danger-outline" disabled={busy} onClick={() => onAgent(a.name, 'stop')}><Busy on={is('stop')} size={13}><Power size={13} /></Busy> Stop service</button></>
            : <button className="button small primary" disabled={busy} onClick={() => onAgent(a.name, 'start')}><Busy on={is('start')} size={13}><Power size={13} /></Busy> Start service</button>)
          : <>{tmux && <button className="button small" disabled={busy} onClick={() => onAgent(a.name, 'start')}><Busy on={is('start')} size={13}><Play size={13} /></Busy> {procs.length ? 'New workspace' : 'Launch'}</button>}
              {procs.length > 0 && <button className="button small danger-outline" disabled={busy} onClick={() => onAgent(a.name, 'stop')}><Busy on={is('stop')} size={13}><Power size={13} /></Busy> Stop all</button>}
              {!tmux && !procs.length && <span className="agent-note">Install tmux to launch from here</span>}</>}</div>}
        {detailed && procs.length > 0 && <div className="process-list">{[...procs].sort((x, y) => y.elapsed - x.elapsed).map(p =>
          <div key={p.pid}><span className="mono">{p.pid}</span><span className="pname">{p.name}</span><span>{pct1(p.cpu)}%</span><span className="mono dim">{elapsed(p.elapsed)}</span>
            {!meta.service ? <button className="proc-kill" title={`Stop PID ${p.pid}`} aria-label={`Stop ${p.name} PID ${p.pid}`} disabled={busy} onClick={() => onAgent(a.name, 'stop', p.pid)}><X size={13} /></button> : <span />}</div>)}</div>}
      </div>;
    })}</div>
    {detailed && absent.length > 0 && <details className="agents-absent"><summary>Not installed on this machine: {absent.map(a => agentTitle(a.name)).join(', ')}</summary>
      {absent.map(a => AGENT_META[a.name] && <InstallHint key={a.name} meta={AGENT_META[a.name]} label />)}</details>}
  </Panel>;
});

const VENDORS = {nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel'} as const;
export const GpuPanel = memo(function GpuPanel({d}: {d: Status | null}) {
  if (!d?.gpu?.available || !featureOn(d.features, 'gpu')) return null;
  return <>{d.gpu.items.map(g => {
    const hist = g.history || [], times = hist.map(p => p.at), tempL = levelFor(g.temperature ?? 0, 80, 88);
    const metrics: [string, string, string?][] = [
      ['Usage', g.utilization != null ? `${g.utilization}%` : '—', g.utilizationSource === 'idle-residency' ? 'Time the GPU was busy' : undefined],
      [g.kind === 'integrated' && !g.memory ? 'Memory' : 'GPU memory', g.memory ? `${bytes(g.memory.used)} / ${bytes(g.memory.total)}` : g.kind === 'integrated' ? 'Shared' : '—'],
      ['Temperature', g.temperature != null ? `${g.temperature}°C` : '—'],
      ['Power', g.power != null ? `${g.power.toFixed(0)} W${g.powerLimit ? ` / ${g.powerLimit.toFixed(0)} W` : ''}` : '—'],
      ['Fan', g.fan != null ? `${g.fan}%${g.fanRpm ? ` · ${g.fanRpm} rpm` : ''}` : g.fanRpm != null ? `${g.fanRpm} rpm` : '—'],
      ['Speed', g.clock != null ? `${g.clock}${g.clockMax ? ` / ${g.clockMax}` : ''} MHz` : '—'],
    ];
    const charted = [{label: 'Usage %', color: 'var(--pink)', key: 'utilization'}, {label: 'Temperature °C', color: 'var(--red)', key: 'temperature'}, {label: 'Power W', color: 'var(--sky)', key: 'power'}].filter(c => hist.some(p => p[c.key as 'utilization'] != null));
    const techSub = [`${VENDORS[g.vendor]} · ${g.kind}`, g.driver && `driver ${g.driver}${g.driverVersion ? ` ${g.driverVersion}` : ''}`, g.pstate, g.id].filter(Boolean).join(' · ');
    const sub = `${VENDORS[g.vendor]} · ${g.kind === 'integrated' ? 'Built-in graphics' : 'Dedicated GPU'}`;
    const hasU = g.processes.some(p => p.utilization != null);
    return <Panel key={g.id} title={g.name} sub={<span title={techSub}>{sub}</span>} className="gpu-panel">
      {g.note && <div className="gpu-note"><AlertTriangle size={14} />{g.note}</div>}
      <div className="gpu-metrics">{metrics.map(([k, v, tip]) => <div key={k} title={tip}><small>{k}</small><strong style={k === 'Temperature' && tempL !== 'ok' ? {color: levelColor[tempL]} : undefined}>{v}</strong></div>)}</div>
      {(g.memory || (g.powerLimit && g.power != null)) && <div className="gpu-meters">
        {g.memory && <div><div className="meter-legend"><span>GPU memory</span><span>{g.memory.percent}%</span></div><div className="meter"><span style={{width: `${g.memory.percent}%`, background: 'var(--amber)'}} /></div></div>}
        {g.powerLimit && g.power != null && <div><div className="meter-legend"><span>Power</span><span>{Math.round((g.power / g.powerLimit) * 100)}%</span></div><div className="meter"><span style={{width: `${Math.min(100, (g.power / g.powerLimit) * 100)}%`, background: 'var(--pink)'}} /></div></div>}
      </div>}
      {charted.length > 0 && hist.length > 1 && <div className="gpu-temp-chart">
        <AreaChart series={charted.map(c => ({label: c.label, color: c.color, values: hist.map(p => p[c.key as 'utilization'] ?? 0)}))} times={times} format={v => String(Math.round(v))} height={140} />
        <div className="chart-legend">{charted.map(c => <span key={c.key}><i style={{background: c.color}} />{c.label}</span>)}</div>
      </div>}
      <div className="gpu-procs"><h4>Apps using this GPU</h4>
        {g.processes.length ? <div className={`process-list${hasU ? ' with-util' : ''}`}>{g.processes.map(p => <div key={p.pid}><span className="mono">{p.pid}</span><span className="pname">{p.name}</span>{hasU && <span>{p.utilization != null ? `${p.utilization}%` : '—'}</span>}<span>{p.memory ? bytes(p.memory) : '—'}</span></div>)}</div>
          : <p className="dim">Nothing is using the GPU right now.</p>}
      </div>
    </Panel>;
  })}</>;
});

export const ModelsPanel = ({d}: {d: Status | null}) => (
  <Panel title="Loaded AI models" sub="Models ready to answer in Ollama">
    {d?.models.length ? <div className="models">{d.models.map(m => { const vram = m.size ? Math.round((m.size_vram / m.size) * 100) : 0; return <div key={m.name}><span className="resource-icon violet"><Layers size={16} /></span><strong>{m.name}</strong><div className="model-meta"><span>{bytes(m.size)}</span><div className="meter small"><span style={{width: `${vram}%`, background: 'var(--violet)'}} /></div><span>{vram}% GPU</span></div></div>; })}</div>
      : <Empty compact icon={Layers} title="No models loaded">Models appear here while Ollama keeps them ready in memory.</Empty>}
  </Panel>
);

export function HostDetails({d, uptime}: {d: Status | null; uptime: number}) {
  const rows: [string, React.ReactNode][] = [
    ['Name', d?.hostname],
    ['Processor', d?.cpuModel],
    ['Memory', d && bytes(d.memory.total)],
    ['Main drive', d?.disk && bytes(d.disk.total)],
    ['Running for', d && elapsed(uptime)],
  ];
  const techRows: [string, React.ReactNode][] = [
    ['Operating system', d?.platform],
    ['Processor cores', d?.cores],
    ['Load average (1 / 5 / 15m)', d?.load.map(v => v.toFixed(2)).join(' / ')],
  ];
  return <div className="host-grid">
    <Panel title="This computer" sub="Hardware and system summary">
      <dl className="detail-list">{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v ?? '—'}</dd></div>)}</dl>
      <details className="details-box">
        <summary>Technical details &amp; network addresses</summary>
        <dl className="detail-list compact">{techRows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v ?? '—'}</dd></div>)}</dl>
        {!!d?.interfaces.length && <>
          <h4 className="details-subhead">Local network addresses</h4>
          <dl className="detail-list compact">{d.interfaces.map(n => <div key={n.name + n.address}><dt className="mono">{n.name}</dt><dd className="mono">{n.address}</dd></div>)}</dl>
        </>}
      </details>
    </Panel>
    <div className="host-side">
      <Panel title="Sleep history" sub={d?.sleep ? `Started ${new Date(d.sleep.bootAt).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})}` : 'Recent sleep periods'}>
        {d?.sleep?.periods.length ? <dl className="detail-list">{[...d.sleep.periods].reverse().map(p => <div key={p.from}><dt>{new Date(p.from).toLocaleDateString([], {weekday: 'short', month: 'short', day: 'numeric'})}</dt><dd><span className="mono">{clock(p.from)} → {clock(p.to)}</span> <span className="dim">· {elapsed((p.to - p.from) / 1000)}</span></dd></div>)}</dl>
          : <Empty compact icon={Clock} title="Awake since startup">This computer hasn’t gone to sleep since it last started.</Empty>}
      </Panel>
    </div>
  </div>;
}

type SortKey = 'name' | 'pid' | 'cpu' | 'memory' | 'elapsed';
export const ProcessesPanel = memo(function ProcessesPanel({d}: {d: Status | null}) {
  const [sort, setSort] = useState<{key: SortKey; desc: boolean}>({key: 'cpu', desc: true}), [q, setQ] = useState('');
  const rows = useMemo(() => (d?.processes || []).filter(p => !q || p.name.toLowerCase().includes(q.toLowerCase()) || String(p.pid).includes(q)).sort((a, b) => {
    const x = a[sort.key], y = b[sort.key], c = typeof x === 'string' ? x.localeCompare(y as string) : (x as number) - (y as number);
    return sort.desc ? -c : c;
  }), [d, sort, q]);
  const cols: [SortKey, string, string?][] = [['name', 'App / task'], ['pid', 'ID', 'hide-sm'], ['cpu', 'CPU', 'num'], ['memory', 'Memory', 'num'], ['elapsed', 'Running', 'num hide-sm']];
  const pick = (key: SortKey) => setSort(s => ({key, desc: s.key === key ? !s.desc : key !== 'name'}));
  const arrow = (k: SortKey) => sort.key === k ? (sort.desc ? <ArrowDown size={12} /> : <ArrowUp size={12} />) : <ArrowUpDown size={12} />;
  const maxCpu = Math.max(1, ...rows.map(p => p.cpu)), maxMem = Math.max(1, ...rows.map(p => p.memory)), total = d?.processes.length ?? 0;
  const bar = (v: number, m: number, c: string) => <div className="usage"><span>{v.toFixed(1)}%</span><i><b style={{width: `${Math.min(100, (v / m) * 100)}%`, background: c}} /></i></div>;
  return <Panel title="Busiest apps & tasks" className="proc-panel" sub={d ? `${rows.length === total ? total : `${rows.length} of ${total}`} active tasks` : 'Active apps and background tasks'} action={<SearchBox value={q} onChange={setQ} placeholder="Filter by name" />}>
    <div className="proc-sort" role="group" aria-label="Sort tasks"><span>Sort</span>{(['cpu', 'memory', 'elapsed', 'name'] as SortKey[]).map(k =>
      <button key={k} className={sort.key === k ? 'selected' : ''} aria-pressed={sort.key === k} onClick={() => pick(k)}>{{cpu: 'CPU', memory: 'Memory', elapsed: 'Running', name: 'Name', pid: 'ID'}[k]}{sort.key === k && arrow(k)}</button>)}</div>
    {!d ? <div className="pad"><Skeleton h={120} /></div> : !rows.length ? <Empty icon={Search} title="No matches">Nothing matches “{q}”.</Empty>
      : <Table className="proc-table"><TableHeader><TableRow>{cols.map(([k, l, c = '']) => <TableHead key={k} className={c} aria-sort={sort.key === k ? (sort.desc ? 'descending' : 'ascending') : undefined}><button className={`sort ${sort.key === k ? 'on' : ''}`} title={k === 'cpu' ? 'Average CPU share since the task started' : undefined} onClick={() => pick(k)}>{l}{arrow(k)}</button></TableHead>)}</TableRow></TableHeader>
          <TableBody>{rows.map((p: Proc) => <TableRow key={p.pid}>
            <TableCell className="proc-name"><strong className="pname" title={p.name}>{p.name}</strong><small className="proc-meta">{elapsed(p.elapsed)}</small></TableCell>
            <TableCell className="mono dim hide-sm">{p.pid}</TableCell>
            <TableCell className="num">{bar(p.cpu, maxCpu, 'var(--lime)')}</TableCell>
            <TableCell className="num">{bar(p.memory, maxMem, 'var(--violet)')}</TableCell>
            <TableCell className="num mono dim hide-sm">{elapsed(p.elapsed)}</TableCell>
          </TableRow>)}</TableBody></Table>}
  </Panel>;
});

export const EventsPanel = memo(function EventsPanel({d, now}: {d: Status | null; now: number}) {
  const ev = (d?.events || []).filter(e => !/^Polling (paused|resumed)/.test(e.message)).slice(0, 6);
  return <Panel title="Recent activity" sub="Changes you’ve made from Homebase">
    {ev.length ? <ol className="timeline">{ev.map((e, i) => <li key={e.at + e.message + i}><i /><span>{e.message}</span><small title={new Date(e.at).toLocaleString()}>{ago(now - e.at)} · {clock(e.at)}</small></li>)}</ol>
      : <Empty compact icon={Activity} title="No recent changes">Starts, stops, and other actions will show up here.</Empty>}
  </Panel>;
});
