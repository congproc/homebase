'use client';
import {lazy, Suspense, useCallback, useEffect, useRef, useState} from 'react';
import {Activity, BarChart3, Box, ChevronRight, Clock, Copy, Download, Globe, HardDrive, LayoutDashboard, Menu, Plug, Plus, RefreshCw, Search, Server, Terminal, Trash2, Zap} from 'lucide-react';
import {Toaster, toast} from 'sonner';
import {Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut, ConfirmProvider, Dialog, DialogContent, DialogDescription, DialogTitle, LogoMark, Sidebar, SidebarContent, SidebarFooter, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useConfirm, useSidebar, useStatusFavicon} from '../src/components/ui';
import {ActivityPanel, AiPanel, ContainersPanel, EventsPanel, GpuPanel, HealthPanel, HostDetails, ModelsPanel, Pill, ProcessesPanel, Skeleton, StatCards, TmuxPanel, agentTitle} from '../src/components/panels';
import {ago, apiPost, clock, copyText, elapsed, featureOn, health, registerMonitoringTool} from '../src/lib/format';
import {loadDashboardSnapshot, purgeHostCache, recordMetricSample, saveDashboardSnapshot} from '../src/lib/offline-store';
import type {FeatureId, Features, Level, Status} from '../src/lib/types';

const PowerPanel = lazy(() => import('../src/PowerPanel'));
const EnergyPanel = lazy(() => import('../src/EnergyPanel'));
const PowerProfilePanel = lazy(() => import('../src/PowerProfilePanel').then(m => ({default: m.PowerProfilePanel})));
const AdvisorPanel = lazy(() => import('../src/PowerProfilePanel').then(m => ({default: m.AdvisorPanel})));
const SetupPanel = lazy(() => import('../src/HostPanels').then(m => ({default: m.SetupPanel})));
const SettingsPanel = lazy(() => import('../src/components/SettingsForms').then(m => ({default: m.SettingsPanel})));
const OfflineCachePanel = lazy(() => import('../src/HostPanels').then(m => ({default: m.OfflineCachePanel})));
const FeaturesPanel = lazy(() => import('../src/HostPanels').then(m => ({default: m.FeaturesPanel})));
const MachinePower = lazy(() => import('../src/HostPanels').then(m => ({default: m.MachinePower})));
const UpdatePanel = lazy(() => import('../src/HostPanels').then(m => ({default: m.UpdatePanel})));
const TrafficPanel = lazy(() => import('../src/TrafficPanel'));
const StoragePanel = lazy(() => import('../src/StoragePanel'));
const AiLimitsPanel = lazy(() => import('../src/AiLimitsPanel'));

const NAV = [
  {name: 'Overview', slug: 'overview', icon: LayoutDashboard, group: 'Monitor', blurb: 'A quick look at how your server is doing.'},
  {name: 'Resources', slug: 'resources', icon: Activity, group: 'Monitor', blurb: 'Live CPU, memory, and which apps are using them.'},
  {name: 'Storage', slug: 'storage', icon: HardDrive, group: 'Monitor', blurb: 'Drives, free space, and drive health.'},
  {name: 'Traffic', slug: 'traffic', icon: BarChart3, group: 'Monitor', blurb: 'Who visits your hosted sites and security alerts.'},
  {name: 'Services', slug: 'services', icon: Globe, group: 'Workloads', blurb: 'Your apps and containers, and whether they keep the server awake.'},
  {name: 'AI & terminals', slug: 'ai', icon: Zap, group: 'Workloads', blurb: 'AI coding tools, local models, and terminal workspaces.'},
  {name: 'Power', slug: 'power', icon: Plug, group: 'System', blurb: 'Electricity use, power saving, and nightly sleep schedule.'},
  {name: 'Host', slug: 'host', icon: Server, group: 'System', blurb: 'Setup, updates, and details about this computer.'},
] as const;
const GROUPS = ['Monitor', 'Workloads', 'System'] as const;
type PageName = typeof NAV[number]['name'];
type NavItem = typeof NAV[number];
const SUBTABS: Partial<Record<PageName, {id: string; label: string; feature?: FeatureId}[]>> = {
  Services: [{id: 'hosted', label: 'Hosted services'}, {id: 'containers', label: 'Containers', feature: 'docker'}],
  Power: [{id: 'usage', label: 'Usage & cost', feature: 'energy'}, {id: 'save', label: 'Save power'}, {id: 'sleep', label: 'Sleep & desktop'}],
};
const ALIASES: Record<string, string> = {energy: 'power/usage', 'sleep & power': 'power/sleep', containers: 'services/containers', 'hosted services': 'services/hosted', tmux: 'ai', 'tmux sessions': 'ai', 'ai services': 'ai', hosts: 'host'};
const TABS: {name: PageName; label: string}[] = [{name: 'Overview', label: 'Overview'}, {name: 'Resources', label: 'Resources'}, {name: 'AI & terminals', label: 'AI'}, {name: 'Power', label: 'Power'}];
const PAGE_FEATURES: Partial<Record<PageName, FeatureId[]>> = {'AI & terminals': ['ai', 'tmux'], Traffic: ['traffic']};
type Route = {page: PageName; tab?: string};
function resolve(target: string): Route | null {
  const raw = target.replace(/^#?\/?/, ''), [head, tab] = (ALIASES[raw.toLowerCase()] ?? raw).split('/');
  const item = NAV.find(n => n.name === head || n.slug === head.toLowerCase());
  return item ? {page: item.name, tab: tab || undefined} : null;
}
const fromHash = (): Route => resolve(window.location.hash) ?? {page: 'Overview'};
const FKEY = 'homebase.features';
const cachedFeatures = (): Features | null => { try { return JSON.parse(localStorage.getItem(FKEY) || 'null'); } catch { return null; } };
const RANK = {ok: 0, warn: 1, critical: 2} as const;

const prefetched = new Set<PageName>();
function prefetchPage(page: PageName) {
  if (prefetched.has(page)) return;
  prefetched.add(page);
  if (page === 'Storage') void import('../src/StoragePanel');
  else if (page === 'Traffic') void import('../src/TrafficPanel');
  else if (page === 'Services') void import('../src/PowerPanel');
  else if (page === 'AI & terminals') void import('../src/AiLimitsPanel');
  else if (page === 'Power') { void import('../src/EnergyPanel'); void import('../src/PowerProfilePanel'); void import('../src/PowerPanel'); }
  else if (page === 'Host') void import('../src/HostPanels');
}

function useSecondTick(active = true) {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => { if (!document.hidden) setT(Date.now()); }, 1000);
    const onVis = () => { if (!document.hidden) setT(Date.now()); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [active]);
  return t;
}

function TopbarClock() {
  const [text, setText] = useState(() => clock(Date.now()));
  useEffect(() => {
    const sync = () => { const next = clock(Date.now()); setText(prev => prev === next ? prev : next); };
    const id = setInterval(() => { if (!document.hidden) sync(); }, 1000);
    document.addEventListener('visibilitychange', sync);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', sync); };
  }, []);
  return <span className="mono hide-md topbar-clock">{text}</span>;
}

function ConnectionBadge({d, error}: {d: Status | null; error: string}) {
  const t = useSecondTick(!!d);
  return <span className={`connection ${error ? 'offline' : d ? '' : 'pending'}`} title={d ? `Last updated ${clock(d.at, true)}` : undefined}>
    <i />{error ? 'Offline' : d ? <>Live <span className="hide-sm">· {ago(t - d.at)}</span></> : 'Connecting'}
  </span>;
}

function SidebarHost({d, level, title}: {d: Status | null; level: Level; title: string}) {
  const t = useSecondTick(!!d);
  const uptime = (d?.uptime || 0) + (d ? (t - d.at) / 1000 : 0);
  return <div className="workspace"><span className="host-avatar"><Server size={16} /></span>
    <div title={d ? `${d.hostname} · ${d.cores} cores · up ${elapsed(uptime)}` : undefined}><strong>{d?.hostname || 'My server'}</strong><small>{d ? `Up ${elapsed(uptime).split(' ').slice(0, 2).join(' ')}` : 'Connecting…'}</small></div>
    <span className={`pulse-dot level-${level}`} title={title} /></div>;
}

function LiveUptime({d}: {d: Status | null}) {
  const t = useSecondTick(!!d);
  const uptime = (d?.uptime || 0) + (d ? (t - d.at) / 1000 : 0);
  const sl = d?.sleep, asleep = sl?.asleep ?? 0, awake = Math.max(0, uptime - asleep);
  return <div className="host-uptime" title={sl ? `Started ${new Date(sl.bootAt).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})}` : undefined}><Clock size={15} /><div>
    <small>Running for</small>
    <strong className="mono">{d ? elapsed(uptime) : '—'}</strong>
    {sl && <><div className="awake-bar" title={`Awake ${elapsed(awake)} · Asleep ${elapsed(asleep)}`}><span style={{width: `${uptime ? (awake / uptime) * 100 : 100}%`}} /></div>
      <div className="awake-legend"><span><i className="awake" />Awake {elapsed(awake)}</span><span><i className="asleep" />Asleep {asleep >= 60 ? elapsed(asleep) : '0m'}{sl.count ? ` · ${sl.count}×` : ''}</span></div></>}
  </div></div>;
}

export default function Page() { return <ConfirmProvider><Home /></ConfirmProvider>; }

function selfOfflineKey(): string {
  try {
    const pin = JSON.parse(localStorage.getItem('homebase.fleet.self.v1') || 'null') as {hostId?: string} | null;
    if (pin?.hostId && typeof pin.hostId === 'string') return pin.hostId;
  } catch { /* private */ }
  return `origin:${window.location.host}`;
}

function Home() {
  const ask = useConfirm();
  useEffect(registerMonitoringTool, []);
  const [d, setData] = useState<Status | null>(null), [error, setError] = useState(''), [cachedView, setCachedView] = useState(false), [route, setRoute] = useState<Route>(fromHash);
  const [output, setOutput] = useState<{title: string; body: string; session?: string; container?: string} | null>(null);
  const [creating, setCreating] = useState(false), [name, setName] = useState(''), [busy, setBusy] = useState(false), [pending, setPending] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false), [refreshTick, setRefreshTick] = useState(0), [now, setNow] = useState(() => Date.now()), [palette, setPalette] = useState(false), [updateReq, setUpdateReq] = useState(0);
  const page = route.page;

  const setPage = useCallback((target: string, replace = false) => {
    const next = resolve(target); if (!next) return;
    setRoute(next);
    const hash = `#/${NAV.find(n => n.name === next.page)!.slug}${next.tab ? '/' + next.tab : ''}`;
    if (window.location.hash !== hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash);
    window.scrollTo({top: 0});
  }, []);
  useEffect(() => { const onPop = () => setRoute(fromHash()); window.addEventListener('popstate', onPop); return () => window.removeEventListener('popstate', onPop); }, []);

  useEffect(() => {
    let live = true;
    void loadDashboardSnapshot<Status>(selfOfflineKey()).then(cached => {
      if (!live || !cached) return;
      setData(prev => {
        if (prev) return prev;
        setCachedView(true);
        return cached.data;
      });
    });
    return () => { live = false; };
  }, []);

  const inFlight = useRef<Promise<void> | null>(null);
  const refresh = useCallback(() => inFlight.current ??= (async () => {
    const cacheKey = selfOfflineKey();
    try {
      const r = await fetch('/api/status', {signal: AbortSignal.timeout(8000)});
      if (r.status === 403) {
        void purgeHostCache(cacheKey);
        setData(null);
        setCachedView(false);
        setError('Access denied — cached data cleared.');
        return;
      }
      if (!r.ok) throw Error('Local agent is unavailable');
      const next = await r.json() as Status;
      setData(next);
      setCachedView(false);
      setNow(Date.now());
      setError('');
      void saveDashboardSnapshot(cacheKey, next);
      const aiPeak = Array.isArray(next.aiLimits) && next.aiLimits.length
        ? Math.max(...next.aiLimits.map(a => a.maxPercent ?? 0))
        : null;
      void recordMetricSample(cacheKey, {
        at: next.at,
        cpu: next.cpu,
        memory: next.memory.percent,
        disk: next.disk?.percent ?? null,
        power: next.energy?.available ? next.energy.watts : null,
        energyWh: next.energy?.available ? next.energy.today : null,
        aiPeak,
      });
    } catch {
      setError('Your server is offline — showing the last saved view. Buttons are paused until it reconnects.');
    } finally {
      inFlight.current = null;
    }
  })(), []);
  useEffect(() => {
    const first = setTimeout(refresh, 0), poll = setInterval(() => { if (!document.hidden) refresh(); }, 5000), tick = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 15000);
    const onVis = () => { if (!document.hidden) { setNow(Date.now()); refresh(); } };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearTimeout(first); clearInterval(poll); clearInterval(tick); document.removeEventListener('visibilitychange', onVis); };
  }, [refresh]);
  const manualRefresh = async () => { setRefreshing(true); setRefreshTick(n => n + 1); await Promise.all([refresh(), new Promise(r => setTimeout(r, 180))]); setRefreshing(false); };

  const liveToken = error || cachedView ? undefined : d?.token;
  const action = async (kind: 'docker' | 'tmux' | 'agent', id: string, act: string, label = id, pid?: number) => {
    if (!d || !liveToken) { toast.error('Offline — actions are disabled until reconnected.'); return; }
    setBusy(true); setPending(`${kind}:${id}:${act}`);
    try {
      const res = await apiPost<{output?: string}>('/api/action', liveToken, {kind, id, action: act, pid});
      if (act === 'logs') setOutput({title: `Container logs · ${label}`, body: res.output || 'No output yet.', container: id});
      else if (act === 'capture') setOutput({title: `Session · ${id}`, body: res.output || 'No output yet.', session: id});
      else {
        if (kind === 'agent' && act === 'start') toast.success(`${label} started in tmux session “${res.output}”`, {description: `Attach with: tmux attach -t ${res.output}`});
        else if (kind === 'agent' || (kind === 'tmux' && act === 'kill')) toast.success(res.output || `${label}: ${act} done`);
        else toast.success(act === 'create' ? `Session “${id}” created` : `${label}: ${act} completed`);
        if (act === 'kill') setOutput(null); setCreating(false); setName('');
      }
      await refresh();
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); setPending(null); }
  };

  const [savedFeatures] = useState(cachedFeatures), features = d?.features ?? savedFeatures, fKey = d?.features ? JSON.stringify(d.features) : '';
  useEffect(() => { if (fKey) try { localStorage.setItem(FKEY, fKey); } catch { /* private */ } }, [fKey]);
  const has = useCallback((f: FeatureId) => featureOn(features, f), [features]);
  const pages: NavItem[] = NAV.filter(n => { const f = PAGE_FEATURES[n.name]; return !f || f.some(has); });
  const tabs = (SUBTABS[page] || []).filter(t => !t.feature || has(t.feature)), tab = tabs.find(t => t.id === route.tab)?.id ?? tabs[0]?.id;
  useEffect(() => { const f = PAGE_FEATURES[page]; if (d?.features && f && !f.some(x => d.features![x].on)) setPage('Overview', true); }, [d?.features, page, setPage]);

  const keyRef = useRef({setPage, manualRefresh, pages});
  useEffect(() => { keyRef.current = {setPage, manualRefresh, pages}; });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette(p => !p); return; }
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || t.closest('input,textarea,select,[contenteditable=true],[role=dialog]')) return;
      if (/^[0-9]$/.test(e.key)) { const item = keyRef.current.pages[(Number(e.key) + 9) % 10]; if (item) keyRef.current.setPage(item.name); }
      else if (e.key === 'r') keyRef.current.manualRefresh();
      else if (e.key === '/') { e.preventDefault(); setPalette(true); }
    };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, []);

  const containers = d?.containers.items || [], sessions = d?.sessions.items || [], uptime = (d?.uptime || 0) + (d ? (now - d.at) / 1000 : 0);
  const nav = NAV.find(n => n.name === page)!, h = health(d, error), stale = d ? now - d.at : 0, unread = d?.alertsUnread || 0;
  const low = (d?.space || []).filter(s => s.level !== 'ok'), aiHot = (d?.aiLimits || []).filter(a => a.level !== 'ok');
  const counts: Partial<Record<PageName, number>> = {...(unread ? {Traffic: unread} : {}), ...(low.length ? {Storage: low.length} : {}), ...(aiHot.length ? {'AI & terminals': aiHot.length} : {})};
  useStatusFavicon(h.level);
  useEffect(() => { document.title = `${unread ? `(${unread}) ` : ''}${page} · Homebase`; }, [page, unread]);

  // Escalation toasts: unread alerts, disk space, AI limits.
  const prevRef = useRef<{unread: number | null; space: Map<string, string> | null; ai: Map<string, string> | null}>({unread: null, space: null, ai: null});
  const escKey = `${d?.alertsUnread ?? ''}|${(d?.space || []).map(s => `${s.mount}=${s.level}`).join(',')}|${(d?.aiLimits || []).map(a => `${a.agent}=${a.level}`).join(',')}`;
  useEffect(() => {
    if (!d) return;
    if (d.alertsUnread !== undefined) {
      if (prevRef.current.unread !== null && d.alertsUnread > prevRef.current.unread) {
        const diff = d.alertsUnread - prevRef.current.unread;
        toast.warning(`${diff} new security ${diff === 1 ? 'alert' : 'alerts'}`, {description: 'Failed sign-ins or a new public device on your hosted site.', action: {label: 'View', onClick: () => setPage('Traffic')}});
      }
      prevRef.current.unread = d.alertsUnread;
    }
    if (d.space) {
      for (const s of d.space) if (prevRef.current.space && RANK[s.level] > RANK[(prevRef.current.space.get(s.mount) as keyof typeof RANK) ?? 'ok'])
        toast.warning(`${s.mount} is ${s.percent}% full`, {description: s.daysLeft != null ? `At the current rate it fills up in about ${Math.max(1, Math.round(s.daysLeft))} days.` : 'Free some space before it fills up.', action: {label: 'Review', onClick: () => setPage('Storage')}});
      prevRef.current.space = new Map(d.space.map(s => [s.mount, s.level]));
    }
    if (d.aiLimits?.length) {
      for (const a of d.aiLimits) if (prevRef.current.ai && RANK[a.level] > RANK[(prevRef.current.ai.get(a.agent) as keyof typeof RANK) ?? 'ok']) {
        const win = a.topWindow ? `${a.topWindow.group ? `${a.topWindow.group} · ` : ''}${a.topWindow.label}` : 'limit';
        toast.warning(`${agentTitle(a.agent)} ${win} at ${Math.round(a.maxPercent)}%`, {description: a.maxPercent >= 100 ? 'Subscription limit reached for this window.' : 'Approaching the subscription limit for this window.', action: {label: 'View', onClick: () => setPage('AI & terminals')}});
      }
      prevRef.current.ai = new Map(d.aiLimits.map(a => [a.agent, a.level]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- escKey captures all escalation triggers
  }, [escKey, setPage]);

  const killSession = async (n: string) => {
    if (await ask({title: `Close workspace “${n}”?`, body: 'Everything running inside this terminal workspace will stop. Unsaved work will be lost.', confirm: 'Close workspace', destructive: true})) action('tmux', n, 'kill');
  };
  const agentAction = async (n: string, act: 'start' | 'stop' | 'restart', pid?: number) => {
    const label = agentTitle(n);
    if (n === 'ollama' && act !== 'start' && !(await ask({title: `${act === 'stop' ? 'Stop' : 'Restart'} local AI (Ollama)?`, body: 'Loaded AI models will be unloaded and active chats will pause until it starts again.', confirm: act === 'stop' ? 'Stop Ollama' : 'Restart Ollama', destructive: act === 'stop'}))) return;
    if (n !== 'ollama' && act === 'stop' && !(await ask({title: pid ? `Stop ${label}?` : `Stop all ${label} sessions?`, confirm: pid ? 'Stop session' : 'Stop all', destructive: true,
      body: <>{pid ? 'This running session' : `All ${d?.agents.find(a => a.name === n)?.processes?.length ?? ''} running sessions`} will stop right away. Any task in progress will end.{n === 'claude' && <><br /><br /><strong>Heads-up:</strong> this includes any Claude Code session you are using right now.</>}</>}))) return;
    action('agent', n, act, label, pid);
  };
  const pageFallback = <div className="pad"><Skeleton h={180} /></div>;

  return <SidebarProvider style={{'--sidebar-width': '232px'} as React.CSSProperties}>
    <Sidebar>
      <SidebarHeader className="brand"><span className="brand-symbol" title={h.title}><LogoMark level={h.level} size={19} /></span><span>homebase<span className={`brand-period level-${h.level}`}>.</span></span></SidebarHeader>
      <SidebarContent>
        <SidebarHost d={d} level={h.level} title={h.title} />
        <button className="sidebar-search" onClick={() => setPalette(true)}><Search size={14} /><span>Search & jump</span><kbd>Ctrl K</kbd></button>
        {GROUPS.filter(g => pages.some(p => p.group === g)).map(g => <div className="nav-group" key={g}><div className="nav-label">{g}</div>
          <SidebarMenu className="nav-menu">{pages.map(({name: n, icon: Icon, group}, i) => group === g && <SidebarMenuItem key={n}>
            <NavButton active={page === n} onPrefetch={() => prefetchPage(n)} onClick={() => setPage(n)}><Icon size={17} /><span>{n}</span>
              {counts[n] ? <em className={n === 'Traffic' || n === 'Storage' || n === 'AI & terminals' ? 'alert' : undefined}>{counts[n]}</em> : i < 10 ? <kbd className="nav-key">{(i + 1) % 10}</kbd> : null}</NavButton>
          </SidebarMenuItem>)}</SidebarMenu></div>)}
      </SidebarContent>
      <SidebarFooter>
        <div className="sidebar-bottom">
          <span className="avatar">{(d?.user || '·').replace(/[^a-zA-Z0-9]+/g, ' ').trim().split(' ').slice(0, 2).map(w => w[0]?.toUpperCase()).join('') || '·'}</span>
          <div><strong>{d?.user || 'Local account'}</strong><small>{typeof window !== 'undefined' && window.location.hostname.endsWith('.ts.net') ? 'Via Tailscale' : 'On this computer'}</small></div>
        </div>
        <div className="version"><button className="version-link" onClick={() => setPage('Host')} title="Version and updates">Homebase {d?.version ? `v${d.version}` : ''}</button>
          {d?.updateAvailable ? <button className="version-update" onClick={() => setPage('Host')} title="A newer Homebase is available">UPDATE</button> : <span>LOCAL</span>}</div>
      </SidebarFooter>
    </Sidebar>
    <main className="main">
      <header className="topbar">
        <div><SidebarTrigger /><span className="topbar-logo brand-symbol" aria-hidden="true"><LogoMark level={h.level} size={15} /></span>
          <span className="breadcrumb"><span className="hide-md">{d?.hostname || 'Workspace'}</span><ChevronRight size={13} className="hide-md" /><strong>{page}</strong></span></div>
        <div className="topbar-right">
          <a className="button small" href="/fleet" title="All your machines">Fleet</a>
          {d?.updateAvailable && <button className="button small primary topbar-update" onClick={() => { setPage('Host'); setUpdateReq(n => n + 1); }} title="A newer Homebase is available"><Download size={13} /><span className="hide-sm">Update</span></button>}
          <button className="topbar-search" onClick={() => setPalette(true)} aria-label="Open command palette"><Search size={14} /><span>Search</span><kbd>Ctrl K</kbd></button>
          <ConnectionBadge d={d} error={error} />
          <span className="topbar-divider hide-md" /><TopbarClock />
        </div>
      </header>
      <div className="content" key={page}>
        <div className="page-heading">
          <div><div className="eyebrow"><nav.icon size={12} />{page === 'Overview' ? 'Your server, at a glance' : 'Homebase'}</div><h1>{page}</h1><p>{nav.blurb}</p></div>
          <button className="button" onClick={manualRefresh} disabled={refreshing} title="Refresh (R)"><RefreshCw size={15} className={refreshing ? 'spin' : ''} /><span>Refresh</span></button>
        </div>
        {error && <div role="alert" className="error-banner"><span>{error}</span><small>Last reading: {d ? `${clock(d.at, true)} (${ago(stale)})` : 'none'}</small>
          <button className="button small" onClick={manualRefresh} disabled={refreshing}><RefreshCw size={13} className={refreshing ? 'spin' : ''} /> Retry now</button></div>}
        {(page === 'Overview' || page === 'Host') && <div className={`host-strip level-${h.level}`}>
          <span className="host-icon"><Server size={22} /></span>
          <div className="host-identity"><strong>{d?.hostname || 'My server'}<Pill on={!!d && !error}>{d ? (error ? 'Offline' : 'Online') : 'Connecting'}</Pill></strong>
            <small>{page === 'Overview'
              ? (h.reasons.length ? h.reasons[0] : h.title)
              : <>{d?.platform || 'Checking computer…'}{d?.interfaces[0]?.address && <> <span>·</span> <span className="mono">{d.interfaces[0].address}</span></>}{d?.cpuModel && <span className="hide-md"> <span>·</span> {d.cpuModel}</span>}</>}
            </small></div>
          <LiveUptime d={d} />
          <Suspense fallback={null}><MachinePower token={liveToken} hostname={d?.hostname} user={d?.user} /></Suspense>
        </div>}
        {tabs.length > 1 && <div className="subtabs segmented" role="tablist" aria-label={`${page} sections`}>
          {tabs.map(t => <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'selected' : ''} onClick={() => setPage(`${nav.slug}/${t.id}`)}>{t.label}</button>)}</div>}
        {page === 'Overview' && <><StatCards d={d} go={setPage} /><div className="chart-layout"><ActivityPanel d={d} /><HealthPanel d={d} error={error} go={setPage} /></div><EventsPanel d={d} now={now} /></>}
        {page === 'Resources' && <><StatCards d={d} go={setPage} /><ActivityPanel d={d} /><ProcessesPanel d={d} /><GpuPanel d={d} /></>}
        {page === 'Storage' && <Suspense fallback={pageFallback}><StoragePanel d={d} /></Suspense>}
        {page === 'Traffic' && <Suspense fallback={pageFallback}><TrafficPanel token={liveToken} /></Suspense>}
        {page === 'Services' && <Suspense fallback={pageFallback}>{(tab === 'containers' ? <ContainersPanel d={d} busy={busy || !liveToken} pending={pending} full onAction={(id, act) => action('docker', id, act, containers.find(c => c.ID === id)?.Names)}
          onConfirm={async (c, act) => { if (await ask({title: `${act === 'stop' ? 'Stop' : 'Restart'} ${c.Names}?`, body: `This interrupts whatever is running in the container. ${act === 'stop' ? 'It stays stopped until you start it again.' : 'It should be back within a few seconds.'}`, confirm: act === 'stop' ? 'Stop container' : 'Restart container', destructive: act === 'stop'})) action('docker', c.ID, act, c.Names); }} />
          : <PowerPanel mode="services" token={liveToken} refreshTick={refreshTick} />)}</Suspense>}
        {page === 'AI & terminals' && <>{has('ai') && <Suspense fallback={pageFallback}><AiLimitsPanel now={now} refreshTick={refreshTick} /></Suspense>}{has('ai') && <AiPanel d={d} detailed busy={busy || !liveToken} pending={pending} onAgent={agentAction} />}{has('ai') && !!d?.models.length && <ModelsPanel d={d} />}{has('tmux') && <TmuxPanel d={d} now={now} busy={busy || !liveToken} pending={pending} onOpen={n => action('tmux', n, 'capture')} onCreate={() => setCreating(true)} onKill={killSession} />}</>}
        {page === 'Power' && <Suspense fallback={pageFallback}>{tab === 'usage' && <EnergyPanel live={d?.energy} token={liveToken} />}{tab === 'save' && <><PowerProfilePanel token={liveToken} now={now} /><AdvisorPanel go={setPage} /></>}{tab === 'sleep' && <PowerPanel mode="settings" token={liveToken} hostname={d?.hostname} user={d?.user} />}</Suspense>}
        {page === 'Host' && <><Suspense fallback={pageFallback}><SetupPanel token={liveToken} user={d?.user} /><UpdatePanel token={liveToken} user={d?.user} now={now} autoStart={updateReq} /><SettingsPanel token={liveToken} /><OfflineCachePanel /></Suspense><HostDetails d={d} uptime={uptime} /><Suspense fallback={null}><FeaturesPanel features={d?.features} /></Suspense></>}
        <footer className="page-footer"><span><span className="tiny-dot" /> {error ? 'Readings may be stale' : 'Direct from your machine. No cloud required.'}</span>
          <span className="hide-sm">Press <kbd>1</kbd>–<kbd>{pages.length}</kbd> to switch pages · <kbd>R</kbd> to refresh</span></footer>
      </div>
    </main>
    <MobileTabs page={page} pages={pages} go={setPage} alerts={unread} />
    <Dialog open={palette} onOpenChange={setPalette}><DialogContent className="palette" showCloseButton={false}>
      <DialogTitle className="sr-only">Command palette</DialogTitle><DialogDescription className="sr-only">Jump to a page or run an action</DialogDescription>
      <Command><CommandInput placeholder="Jump to a page, container, or session…" /><CommandList><CommandEmpty>No results.</CommandEmpty>
        <CommandGroup heading="Pages">{pages.map(({name: n, icon: Icon}, i) => <CommandItem key={n} value={`page ${n}`} onSelect={() => { setPage(n); setPalette(false); }}><Icon /><span>{n}</span>{i < 10 && <CommandShortcut>{(i + 1) % 10}</CommandShortcut>}</CommandItem>)}</CommandGroup>
        <CommandGroup heading="Actions">
          <CommandItem value="refresh status" onSelect={() => { setPalette(false); manualRefresh(); }}><RefreshCw /><span>Refresh status</span><CommandShortcut>R</CommandShortcut></CommandItem>
          {has('tmux') && <CommandItem value="new workspace tmux session create" onSelect={() => { setPalette(false); setCreating(true); }}><Plus /><span>New terminal workspace</span></CommandItem>}
        </CommandGroup>
        {containers.length > 0 && <CommandGroup heading="Container logs">{containers.map(c => <CommandItem key={c.ID} value={`logs ${c.Names} ${c.Image}`} onSelect={() => { setPalette(false); action('docker', c.ID, 'logs', c.Names); }}><Box /><span>{c.Names}</span><CommandShortcut>{c.State}</CommandShortcut></CommandItem>)}</CommandGroup>}
        {sessions.length > 0 && <CommandGroup heading="Terminal workspaces">{sessions.map(s => <CommandItem key={s.name} value={`tmux workspace ${s.name}`} onSelect={() => { setPalette(false); action('tmux', s.name, 'capture'); }}><Terminal /><span>{s.name}</span></CommandItem>)}</CommandGroup>}
      </CommandList></Command>
    </DialogContent></Dialog>
    <Dialog open={!!output} onOpenChange={o => !o && setOutput(null)}><DialogContent className="terminal-dialog">
      <DialogTitle>{output?.title}</DialogTitle><DialogDescription>Read-only output from your server · last 80 lines</DialogDescription>
      <TerminalOutput text={output?.body || ''} />
      <div className="dialog-actions">
        <button className="button" onClick={() => copyText(output?.body || '', 'Output copied', 'Clipboard unavailable')}><Copy size={14} /> Copy output</button>
        {output?.session && <button className="button danger-outline" disabled={busy} onClick={() => killSession(output.session!)}><Trash2 size={14} /> Close workspace</button>}
        {output?.session && <button className="button" onClick={() => copyText(`tmux attach-session -t '${output.session!.replaceAll("'", "'\\''")}'`, 'Attach command copied', 'Clipboard unavailable')}><Terminal size={14} /> Copy attach command</button>}
        <button className="button primary" disabled={busy} onClick={() => output?.session ? action('tmux', output.session, 'capture') : output?.container && action('docker', output.container, 'logs', output.title.split(' · ')[1])}><RefreshCw size={14} className={busy ? 'spin' : ''} /> Reload</button>
      </div>
    </DialogContent></Dialog>
    <Dialog open={creating} onOpenChange={setCreating}><DialogContent>
      <DialogTitle>New terminal workspace</DialogTitle><DialogDescription>Creates a background terminal on {d?.hostname || 'this computer'} that stays running when you disconnect.</DialogDescription>
      <form className="dialog-form" onSubmit={e => { e.preventDefault(); action('tmux', name, 'create'); }}>
        <label htmlFor="session-name">Workspace name</label>
        <input id="session-name" autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="my-workspace" pattern="[a-zA-Z0-9_\-]{1,40}" required maxLength={40} autoComplete="off" spellCheck={false} />
        <p className="form-help">Letters, numbers, hyphens, and underscores.</p>
        <div className="dialog-actions"><button type="button" className="button" onClick={() => setCreating(false)}>Cancel</button>
          <button className="button primary" disabled={busy || !name}>{busy ? 'Creating…' : 'Create workspace'}</button></div>
      </form>
    </DialogContent></Dialog>
    <Toaster theme="dark" position="bottom-right" toastOptions={{className: 'toast'}} />
  </SidebarProvider>;
}

function MobileTabs({page, pages, go, alerts}: {page: PageName; pages: NavItem[]; go: (p: string) => void; alerts: number}) {
  const {setOpenMobile} = useSidebar();
  const tabs = TABS.filter(t => pages.some(p => p.name === t.name));
  for (const p of pages) if (tabs.length < TABS.length && !tabs.some(t => t.name === p.name)) tabs.push({name: p.name, label: p.name.split(' ')[0]});
  const inTabs = tabs.some(t => t.name === page), more = NAV.find(n => n.name === page)!;
  return <nav className="mobile-tabs" aria-label="Pages">
    {tabs.map(t => { const Icon = NAV.find(n => n.name === t.name)!.icon; return <button key={t.name} className={page === t.name ? 'on' : ''} aria-current={page === t.name ? 'page' : undefined} onPointerEnter={() => prefetchPage(t.name)} onTouchStart={() => prefetchPage(t.name)} onClick={() => go(t.name)}><Icon size={19} /><span>{t.label}</span></button>; })}
    <button className={inTabs ? '' : 'on'} onClick={() => setOpenMobile(true)} aria-label="More pages">{inTabs ? <Menu size={19} /> : <more.icon size={19} />}<span>{inTabs ? 'More' : more.name.split(' ')[0]}</span>{alerts > 0 && <em>{alerts}</em>}</button>
  </nav>;
}
function NavButton({active, onClick, onPrefetch, children}: {active: boolean; onClick: () => void; onPrefetch: () => void; children: React.ReactNode}) {
  const {isMobile, setOpenMobile} = useSidebar();
  return <SidebarMenuButton isActive={active} className="nav-button" onPointerEnter={onPrefetch} onFocus={onPrefetch} onClick={() => { onClick(); if (isMobile) setOpenMobile(false); }}>{children}</SidebarMenuButton>;
}
function TerminalOutput({text}: {text: string}) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [text]);
  return <pre ref={ref}>{text}</pre>;
}
