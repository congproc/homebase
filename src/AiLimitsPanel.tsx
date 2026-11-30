import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AlertTriangle, Clock, Flame, Gauge, History, RefreshCw, RotateCcw} from 'lucide-react';
import {AreaChart} from './components/charts';
import {AGENT_META, Empty, Panel, Skeleton} from './components/panels';
import {ago, clock, getCached, levelColor, setCached, until} from './lib/format';
import type {AgentLimits, AiLimitsResponse, AiLimitWindow, AiResetCredits} from './lib/types';

const pct = (v: number) => (Number.isInteger(v) ? `${v}%` : `${v.toFixed(1)}%`);
const SRC: Record<AgentLimits['source'], [string, string]> = {
  api: ['Live', 'Read directly from the service usage API using your local login (read-only)'],
  'local-log': ['Local log', 'Parsed locally from the latest Codex session log (fallback when online API is unavailable or disabled)'],
  cache: ['Cached', 'Showing the most recent cached reading because live lookup was unavailable'],
  none: ['Unavailable', 'No usage reading available yet'],
};
const COLORS = ['var(--lime)', 'var(--sky)', 'var(--violet)', 'var(--pink)', 'var(--amber)'];
const fmtTip = (t: number) => new Date(t).toLocaleString([], {weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
const fmtShort = (t: number, now: number) => Math.abs(t - now) < 72e6 ? clock(t) : new Date(t).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
const fmtHist = (t: number, span: number) => span > 1296e5 ? new Date(t).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}) : clock(t);

function WindowRow({w, now}: {w: AiLimitWindow; now: number}) {
  const rem = w.resetsAt != null ? w.resetsAt - now : null, isReset = w.reset || (rem != null && rem <= 0);
  const used = isReset ? 0 : w.usedPercent, left = Math.max(0, Math.round((100 - used) * 10) / 10), level = isReset ? 'ok' : w.level;
  const hitSoon = !isReset && w.forecast?.willHitBeforeReset && w.forecast.hitAt > now;
  return <div className={`ai-win level-${level}`}>
    <div className="ai-win-top"><span className="ai-win-label">{w.label}</span><span className="ai-win-right">
      {hitSoon && w.forecast && <span className="ai-burn" title={`Burning ~${w.forecast.perHour}%/h · projected to reach 100% before reset`}><Flame size={11} /> ~{clock(w.forecast.hitAt)}</span>}
      <strong className={`mono ${level === 'critical' ? 'red' : level === 'warn' ? 'amber' : ''}`}>{pct(used)}</strong></span></div>
    <div className="meter" role="progressbar" aria-label={`${w.group ? `${w.group} ` : ''}${w.label} usage`} aria-valuenow={Math.round(used)} aria-valuemin={0} aria-valuemax={100}>
      <span style={{width: `${Math.min(100, Math.max(0, used))}%`, background: level === 'ok' ? 'var(--lime)' : levelColor[level]}} /></div>
    <div className="ai-win-sub">
      {isReset ? <span className="dim">Window reset</span> : used >= 100 ? <span className="red">Limit reached</span> : <span className="dim">{pct(left)} left</span>}
      {w.resetsAt != null && (isReset ? <span className="ai-reset" title={`Reset ${fmtTip(w.resetsAt)}`}><Clock size={11} /> reset {ago(Math.max(0, now - w.resetsAt))}</span>
        : rem != null && <span className="ai-reset" title={`Resets ${fmtTip(w.resetsAt)}`}><Clock size={11} /> {until(rem)} · {fmtShort(w.resetsAt, now)}</span>)}
    </div>
  </div>;
}

function ResetCreditsBlock({credits, now}: {credits: AiResetCredits; now: number}) {
  const [expanded, setExpanded] = useState(false), items = credits.items || [];
  const active = items.length ? items.reduce((s, c) => s + (c.expiresAt == null || c.expiresAt > now ? (c.count ?? 1) : 0), 0) : credits.availableCount;
  if (!active && !items.length) return null;
  const shown = expanded ? items : items.slice(0, 3);
  return <div className="ai-resets">
    <div className="ai-resets-head"><span><RotateCcw size={12} /> Banked resets</span><span className={`ai-resets-pill${active > 0 ? ' on' : ''}`}>{active} available</span></div>
    {shown.length > 0 && <ul className="ai-resets-list">{shown.map(c => {
      const left = c.expiresAt != null ? c.expiresAt - now : null, exp = left != null && left <= 0;
      const urg = exp ? 'expired' : left != null && left <= 864e5 ? 'urgent' : left != null && left <= 2592e5 ? 'soon' : 'normal';
      const tip = [c.grantedAt != null && `Granted ${fmtTip(c.grantedAt)}`, c.expiresAt != null && `${exp ? 'Expired' : 'Expires'} ${fmtTip(c.expiresAt)}`].filter(Boolean).join(' · ');
      return <li key={c.id} className={`ai-reset-row ${urg}`} title={tip || undefined}>
        <span className="ai-reset-title">{c.title}{c.count && c.count > 1 && <em className="ai-reset-qty">×{c.count}</em>}</span>
        <span className="ai-reset-exp mono">{c.expiresAt == null ? 'No expiry' : exp ? `Expired ${ago(Math.max(0, -left!))}` : `Exp ${until(left!)} · ${fmtShort(c.expiresAt, now)}`}</span></li>;
    })}</ul>}
    {items.length > 3 && <button type="button" className="ai-resets-more" onClick={() => setExpanded(v => !v)}>{expanded ? 'Show fewer' : `Show all ${items.length} resets`}</button>}
  </div>;
}

function AgentLimitCard({a, now}: {a: AgentLimits; now: number}) {
  const meta = AGENT_META[a.agent] || {title: a.agent, cls: '', icon: <Gauge size={20} />, tagline: ''}, [srcText, srcTip] = SRC[a.source];
  const hasGroups = a.windows.some(w => w.group);
  const groups = useMemo(() => {
    if (!hasGroups) return [{name: null as string | null, note: undefined as string | undefined, level: 'ok' as const, windows: a.windows}];
    const map = new Map<string, {name: string; note?: string; level: 'ok' | 'warn' | 'critical'; windows: AiLimitWindow[]}>();
    for (const w of a.windows) {
      const k = w.group || 'General', e = map.get(k) || {name: k, note: w.groupNote, level: 'ok' as const, windows: []};
      e.windows.push(w);
      if (w.level === 'critical') e.level = 'critical'; else if (w.level === 'warn' && e.level === 'ok') e.level = 'warn';
      map.set(k, e);
    }
    return [...map.values()];
  }, [a.windows, hasGroups]);
  const hit = a.windows.some(w => !w.reset && (w.resetsAt == null || w.resetsAt > now) && w.usedPercent >= 100);
  const badgeText = !a.available ? 'No data' : hit ? 'Limit hit' : a.level === 'critical' ? 'Near limit' : a.level === 'warn' ? 'High' : 'OK';
  const badgeCls = !a.available ? 'muted' : a.level === 'critical' ? 'failed' : a.level === 'warn' ? 'warn' : 'green';
  return <article className={`ai-limit-card level-${a.available ? a.level : 'muted'}${hasGroups ? ' has-groups' : ''}`}>
    <div className="ai-limit-head"><span className={`agent-logo ${meta.cls}`}>{meta.icon}</span>
      <div className="ai-limit-title"><h3><span>{meta.title}</span>{a.plan && <span className="ai-plan">{a.plan}</span>}</h3>
        <p title={srcTip}><span className={`ai-src${a.stale ? ' stale' : ''}`}>{srcText}</span>{a.asOf != null && <> · {ago(Math.max(0, now - a.asOf))}</>}</p></div>
      <span className={`status ${badgeCls}`}><i />{badgeText}</span></div>
    {a.available ? <div className={`ai-limit-body${hasGroups ? ' grouped' : ''}`}>{groups.map((g, i) =>
      <div className={`ai-limit-group${g.name ? ` boxed level-${g.level}` : ''}`} key={g.name ?? i}>
        {g.name && <div className="ai-group-head" title={g.note}><span>{g.name}</span>{g.note && <small>{g.note}</small>}</div>}
        <div className="ai-win-list">{g.windows.map(w => <WindowRow key={w.id} w={w} now={now} />)}</div></div>)}</div>
      : <div className="ai-limit-empty">{a.note || 'No usage data recorded yet.'}</div>}
    {a.resetCredits && <ResetCreditsBlock credits={a.resetCredits} now={now} />}
    {(a.extra || (a.available && a.note)) && <div className="ai-limit-foot">{a.extra && <span className="ai-extra">{a.extra}</span>}{a.available && a.note && <span className="ai-note"><AlertTriangle size={12} /> {a.note}</span>}</div>}
  </article>;
}

function LimitsHistory({agents}: {agents: AgentLimits[]}) {
  const chartable = useMemo(() => agents.filter(a => Object.values(a.history || {}).some(pts => pts.length >= 2)), [agents]);
  const [selected, setSelected] = useState(''), active = chartable.find(a => a.agent === selected) || chartable[0];
  const chart = useMemo(() => {
    if (!active?.history) return null;
    const entries = active.windows.map((w, i) => ({w, color: COLORS[i % COLORS.length], pts: active.history?.[w.id] || []})).filter(e => e.pts.length >= 2);
    if (!entries.length) return null;
    const times = [...new Set(entries.flatMap(e => e.pts.map(p => p.at)))].sort((a, b) => a - b);
    if (times.length < 2) return null;
    const series = entries.map(e => {
      const m = new Map(e.pts.map(p => [p.at, p.usedPercent])); let last = e.pts[0].usedPercent;
      return {label: e.w.group ? `${e.w.group.split(' ')[0]} · ${e.w.label}` : e.w.label, color: e.color, values: times.map(t => { if (m.has(t)) last = m.get(t)!; return last; })};
    });
    return {times, series, spanMs: times[times.length - 1] - times[0]};
  }, [active]);
  if (!chartable.length || !chart) return null;
  return <details className="ai-history"><summary><History size={14} /> Usage trend ({chartable.map(a => AGENT_META[a.agent]?.title || a.agent).join(', ')})</summary>
    <div className="ai-history-body">
      {chartable.length > 1 && <div className="segmented ai-history-tabs" role="tablist" aria-label="Service usage history">{chartable.map(a =>
        <button key={a.agent} role="tab" aria-selected={active.agent === a.agent} className={active.agent === a.agent ? 'selected' : ''} onClick={() => setSelected(a.agent)}>{AGENT_META[a.agent]?.title || a.agent}</button>)}</div>}
      <AreaChart series={chart.series} times={chart.times} max={100} format={v => `${Math.round(v)}%`} height={150} gap={27e5} gapLabel="between checks" timeLabel={t => fmtHist(t, chart.spanMs)} />
      <div className="chart-legend">{chart.series.map(s => <span key={s.label}><i style={{background: s.color}} />{s.label}</span>)}</div>
    </div></details>;
}

export default function AiLimitsPanel({now, refreshTick = 0}: {now: number; refreshTick?: number}) {
  const [data, setData] = useState<AiLimitsResponse | null>(() => getCached<AiLimitsResponse>('/api/ai/limits')), [loading, setLoading] = useState(false), [error, setError] = useState('');
  const inflight = useRef<Promise<void> | null>(null);
  const load = useCallback((force = false) => inflight.current ??= (async () => {
    if (force) setLoading(true);
    try { const r = await fetch(`/api/ai/limits${force ? '?refresh=1' : ''}`, {signal: AbortSignal.timeout(15000)}); if (!r.ok) throw Error('Could not read AI usage limits'); setData(setCached('/api/ai/limits', await r.json() as AiLimitsResponse)); setError(''); }
    catch (e) { setError((e as Error).message || 'Could not read AI usage limits'); } finally { inflight.current = null; if (force) setLoading(false); }
  })(), []);
  useEffect(() => {
    load(false);
    const id = setInterval(() => { if (!document.hidden) load(false); }, 60000);
    const onVis = () => { if (!document.hidden) load(false); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [load]);
  useEffect(() => { if (refreshTick > 0) load(true); }, [refreshTick, load]);
  if (data && !data.enabled) return null;
  const agents = data?.agents || [], active = agents.filter(a => a.available).length;
  const totalResets = agents.reduce((sum, a) => { const rc = a.resetCredits; if (!rc) return sum; return sum + (rc.items?.length ? rc.items.reduce((s, c) => s + (c.expiresAt == null || c.expiresAt > now ? (c.count ?? 1) : 0), 0) : rc.availableCount); }, 0);
  const soonest = agents.flatMap(a => a.resetCredits?.items || []).map(c => c.expiresAt).filter((t): t is number => t != null && t > now).sort((a, b) => a - b)[0] ?? null;
  const sub = (!data ? ['Subscription quotas, reset windows and banked resets'] : [
    active ? `${active} of ${agents.length} reporting` : 'Subscription quotas for Claude Code, Codex and Antigravity',
    totalResets > 0 ? `${totalResets} banked ${totalResets === 1 ? 'reset' : 'resets'}${soonest != null && soonest - now <= 2592e5 ? ` · next expires in ${until(soonest - now)}` : ''}` : null,
    data.updatedAt ? `checked ${ago(Math.max(0, now - data.updatedAt))}` : null,
  ].filter(Boolean)).join(' · ');
  return <Panel title="Usage limits" sub={sub} className="ai-limits-panel" action={<button className="button small" onClick={() => load(true)} disabled={loading} title="Refresh usage limits"><RefreshCw size={13} className={loading ? 'spin' : ''} /> Refresh</button>}>
    {error && !data ? <Empty compact icon={AlertTriangle} title="Unable to load usage limits">{error}</Empty>
      : !data ? <div className="ai-limits-grid count-3">{[0, 1, 2].map(i => <div className="ai-limit-card" key={i}><Skeleton h={148} /></div>)}</div>
      : !agents.length ? <Empty compact icon={Gauge} title="No trackable AI services detected">Install and sign in to Claude Code, Codex or Antigravity to see subscription limits here.</Empty>
      : <><div className={`ai-limits-grid count-${agents.length}`}>{agents.map(a => <AgentLimitCard key={a.agent} a={a} now={now} />)}</div><LimitsHistory agents={agents} /></>}
  </Panel>;
}
