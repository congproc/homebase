import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AlertTriangle, Clock, Flame, Gauge, History, RefreshCw, RotateCcw} from 'lucide-react';
import {AreaChart} from './components/charts';
import {AGENT_META, Empty, Panel, Skeleton} from './components/panels';
import {ago, clock, levelColor, until} from './lib/format';
import type {AgentLimits, AiLimitsResponse, AiLimitWindow, AiResetCredits} from './lib/types';

const pct = (v: number) => (Number.isInteger(v) ? `${v}%` : `${v.toFixed(1)}%`);

const SOURCE_LABEL: Record<AgentLimits['source'], {text: string; tip: string}> = {
  api: {text: 'Live', tip: 'Read directly from the service usage API using your local login (read-only)'},
  'local-log': {text: 'Local log', tip: 'Parsed locally from the latest Codex session log (fallback when online API is unavailable or disabled)'},
  cache: {text: 'Cached', tip: 'Showing the most recent cached reading because live lookup was unavailable'},
  none: {text: 'Unavailable', tip: 'No usage reading available yet'},
};

const SERIES_COLORS = ['var(--lime)', 'var(--sky)', 'var(--violet)', 'var(--pink)', 'var(--amber)'];

function formatResetTooltip(t: number) {
  return new Date(t).toLocaleString([], {weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
}

function formatShortDate(t: number, now: number) {
  const diff = Math.abs(t - now);
  if (diff < 20 * 3600000) return clock(t);
  return new Date(t).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
}

function formatHistoryTime(t: number, spanMs: number) {
  if (spanMs > 36 * 3600000) return new Date(t).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});
  return clock(t);
}

function WindowRow({w, now}: {w: AiLimitWindow; now: number}) {
  const remainingMs = w.resetsAt != null ? w.resetsAt - now : null;
  const isReset = w.reset || (remainingMs != null && remainingMs <= 0);
  const used = isReset ? 0 : w.usedPercent;
  const leftPct = Math.max(0, Math.round((100 - used) * 10) / 10);
  const level = isReset ? 'ok' : w.level;
  const barColor = level === 'ok' ? 'var(--lime)' : levelColor[level];
  const hitSoon = !isReset && w.forecast?.willHitBeforeReset && w.forecast.hitAt > now;

  return (
    <div className={`ai-win level-${level}`}>
      <div className="ai-win-top">
        <span className="ai-win-label">{w.label}</span>
        <span className="ai-win-right">
          {hitSoon && w.forecast && (
            <span className="ai-burn" title={`Burning ~${w.forecast.perHour}%/h · projected to reach 100% before reset`}>
              <Flame size={11} /> ~{clock(w.forecast.hitAt)}
            </span>
          )}
          <strong className={`mono ${level === 'critical' ? 'red' : level === 'warn' ? 'amber' : ''}`}>{pct(used)}</strong>
        </span>
      </div>
      <div
        className="meter"
        role="progressbar"
        aria-label={`${w.group ? `${w.group} ` : ''}${w.label} usage`}
        aria-valuenow={Math.round(used)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span style={{width: `${Math.min(100, Math.max(0, used))}%`, background: barColor}} />
      </div>
      <div className="ai-win-sub">
        {isReset ? (
          <span className="dim">Window reset</span>
        ) : used >= 100 ? (
          <span className="red">Limit reached</span>
        ) : (
          <span className="dim">{pct(leftPct)} left</span>
        )}
        {w.resetsAt != null && (isReset ? (
          <span className="ai-reset" title={`Reset ${formatResetTooltip(w.resetsAt)}`}>
            <Clock size={11} /> reset {ago(Math.max(0, now - w.resetsAt))}
          </span>
        ) : remainingMs != null && (
          <span className="ai-reset" title={`Resets ${formatResetTooltip(w.resetsAt)}`}>
            <Clock size={11} /> {until(remainingMs)} · {formatShortDate(w.resetsAt, now)}
          </span>
        ))}
      </div>
    </div>
  );
}

function ResetCreditsBlock({credits, now}: {credits: AiResetCredits; now: number}) {
  const [expanded, setExpanded] = useState(false);
  const items = credits.items || [];
  const activeCount = items.length
    ? items.reduce((sum, c) => sum + (c.expiresAt == null || c.expiresAt > now ? (c.count ?? 1) : 0), 0)
    : credits.availableCount;
  if (!activeCount && !items.length) return null;

  const shown = expanded ? items : items.slice(0, 3);
  const hiddenCount = items.length - shown.length;

  return (
    <div className="ai-resets">
      <div className="ai-resets-head">
        <span><RotateCcw size={12} /> Banked resets</span>
        <span className={`ai-resets-pill${activeCount > 0 ? ' on' : ''}`}>
          {activeCount} available
        </span>
      </div>
      {shown.length > 0 && (
        <ul className="ai-resets-list">
          {shown.map(c => {
            const left = c.expiresAt != null ? c.expiresAt - now : null;
            const expired = left != null && left <= 0;
            const urgency = expired ? 'expired' : left != null && left <= 24 * 3600000 ? 'urgent' : left != null && left <= 72 * 3600000 ? 'soon' : 'normal';
            const tip = [
              c.grantedAt != null && `Granted ${formatResetTooltip(c.grantedAt)}`,
              c.expiresAt != null && `${expired ? 'Expired' : 'Expires'} ${formatResetTooltip(c.expiresAt)}`,
            ].filter(Boolean).join(' · ');
            return (
              <li key={c.id} className={`ai-reset-row ${urgency}`} title={tip || undefined}>
                <span className="ai-reset-title">
                  {c.title}
                  {c.count && c.count > 1 && <em className="ai-reset-qty">×{c.count}</em>}
                </span>
                <span className="ai-reset-exp mono">
                  {c.expiresAt == null ? 'No expiry'
                    : expired ? `Expired ${ago(Math.max(0, -left!))}`
                    : `Exp ${until(left!)} · ${formatShortDate(c.expiresAt, now)}`}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {(hiddenCount > 0 || expanded) && items.length > 3 && (
        <button type="button" className="ai-resets-more" onClick={() => setExpanded(v => !v)}>
          {expanded ? 'Show fewer' : `Show all ${items.length} resets`}
        </button>
      )}
    </div>
  );
}

function AgentLimitCard({a, now}: {a: AgentLimits; now: number}) {
  const meta = AGENT_META[a.agent] || {title: a.agent, cls: '', icon: <Gauge size={20} />, tagline: ''};
  const src = SOURCE_LABEL[a.source];
  const hasGroups = a.windows.some(w => w.group);
  const groups = useMemo(() => {
    if (!hasGroups) return [{name: null as string | null, note: undefined as string | undefined, level: 'ok' as const, windows: a.windows}];
    const map = new Map<string, {name: string; note?: string; level: 'ok' | 'warn' | 'critical'; windows: AiLimitWindow[]}>();
    for (const w of a.windows) {
      const key = w.group || 'General';
      if (!map.has(key)) map.set(key, {name: key, note: w.groupNote, level: 'ok', windows: []});
      const entry = map.get(key)!;
      entry.windows.push(w);
      if (w.level === 'critical') entry.level = 'critical';
      else if (w.level === 'warn' && entry.level === 'ok') entry.level = 'warn';
    }
    return [...map.values()];
  }, [a.windows, hasGroups]);

  const anyReached = a.windows.some(w => !w.reset && (w.resetsAt == null || w.resetsAt > now) && w.usedPercent >= 100);
  const badgeText = !a.available ? 'No data' : anyReached ? 'Limit hit' : a.level === 'critical' ? 'Near limit' : a.level === 'warn' ? 'High' : 'OK';
  const badgeCls = !a.available ? 'muted' : a.level === 'critical' ? 'failed' : a.level === 'warn' ? 'warn' : 'green';

  return (
    <article className={`ai-limit-card level-${a.available ? a.level : 'muted'}${hasGroups ? ' has-groups' : ''}`}>
      <div className="ai-limit-head">
        <span className={`agent-logo ${meta.cls}`}>{meta.icon}</span>
        <div className="ai-limit-title">
          <h3><span>{meta.title}</span>{a.plan && <span className="ai-plan">{a.plan}</span>}</h3>
          <p title={src.tip}>
            <span className={`ai-src${a.stale ? ' stale' : ''}`}>{src.text}</span>
            {a.asOf != null && <> · {ago(Math.max(0, now - a.asOf))}</>}
          </p>
        </div>
        <span className={`status ${badgeCls}`}><i />{badgeText}</span>
      </div>

      {a.available ? (
        <div className={`ai-limit-body${hasGroups ? ' grouped' : ''}`}>
          {groups.map((g, gi) => (
            <div className={`ai-limit-group${g.name ? ` boxed level-${g.level}` : ''}`} key={g.name ?? gi}>
              {g.name && (
                <div className="ai-group-head" title={g.note}>
                  <span>{g.name}</span>
                  {g.note && <small>{g.note}</small>}
                </div>
              )}
              <div className="ai-win-list">
                {g.windows.map(w => <WindowRow key={w.id} w={w} now={now} />)}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="ai-limit-empty">{a.note || 'No usage data recorded yet.'}</div>
      )}

      {a.resetCredits && <ResetCreditsBlock credits={a.resetCredits} now={now} />}

      {(a.extra || (a.available && a.note)) && (
        <div className="ai-limit-foot">
          {a.extra && <span className="ai-extra">{a.extra}</span>}
          {a.available && a.note && <span className="ai-note"><AlertTriangle size={12} /> {a.note}</span>}
        </div>
      )}
    </article>
  );
}

function LimitsHistory({agents}: {agents: AgentLimits[]}) {
  const chartable = useMemo(() => agents.filter(a => {
    const hist = a.history || {};
    return Object.values(hist).some(pts => pts.length >= 2);
  }), [agents]);
  const [selected, setSelected] = useState<string>('');
  const active = chartable.find(a => a.agent === selected) || chartable[0];

  const chartData = useMemo(() => {
    if (!active?.history) return null;
    const entries = active.windows
      .map((w, i) => ({
        w,
        color: SERIES_COLORS[i % SERIES_COLORS.length],
        pts: active.history?.[w.id] || [],
      }))
      .filter(e => e.pts.length >= 2);
    if (!entries.length) return null;
    const times = [...new Set(entries.flatMap(e => e.pts.map(p => p.at)))].sort((a, b) => a - b);
    if (times.length < 2) return null;
    const series = entries.map(e => {
      const byTime = new Map(e.pts.map(p => [p.at, p.usedPercent]));
      let last = e.pts[0].usedPercent;
      return {
        label: e.w.group ? `${e.w.group.split(' ')[0]} · ${e.w.label}` : e.w.label,
        color: e.color,
        values: times.map(t => {
          if (byTime.has(t)) last = byTime.get(t)!;
          return last;
        }),
      };
    });
    return {times, series, spanMs: times[times.length - 1] - times[0]};
  }, [active]);

  if (!chartable.length || !chartData) return null;

  return (
    <details className="ai-history">
      <summary><History size={14} /> Usage trend ({chartable.map(a => AGENT_META[a.agent]?.title || a.agent).join(', ')})</summary>
      <div className="ai-history-body">
        {chartable.length > 1 && (
          <div className="segmented ai-history-tabs" role="tablist" aria-label="Service usage history">
            {chartable.map(a => (
              <button key={a.agent} role="tab" aria-selected={active.agent === a.agent}
                className={active.agent === a.agent ? 'selected' : ''}
                onClick={() => setSelected(a.agent)}>
                {AGENT_META[a.agent]?.title || a.agent}
              </button>
            ))}
          </div>
        )}
        <AreaChart
          series={chartData.series}
          times={chartData.times}
          max={100}
          format={v => `${Math.round(v)}%`}
          height={150}
          gap={45 * 60000}
          gapLabel="between checks"
          timeLabel={t => formatHistoryTime(t, chartData.spanMs)}
        />
        <div className="chart-legend">
          {chartData.series.map(s => <span key={s.label}><i style={{background: s.color}} />{s.label}</span>)}
        </div>
      </div>
    </details>
  );
}

export default function AiLimitsPanel({now, refreshTick = 0}: {now: number; refreshTick?: number}) {
  const [data, setData] = useState<AiLimitsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const inflight = useRef<Promise<void> | null>(null);

  const load = useCallback((force = false) => inflight.current ??= (async () => {
    if (force) setLoading(true);
    try {
      const r = await fetch(`/api/ai/limits${force ? '?refresh=1' : ''}`, {signal: AbortSignal.timeout(15000)});
      if (!r.ok) throw Error('Could not read AI usage limits');
      setData(await r.json());
      setError('');
    } catch (e) {
      setError((e as Error).message || 'Could not read AI usage limits');
    } finally {
      inflight.current = null;
      if (force) setLoading(false);
    }
  })(), []);

  useEffect(() => {
    load(false);
    const id = setInterval(() => { if (!document.hidden) load(false); }, 60000);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    if (refreshTick > 0) load(true);
  }, [refreshTick, load]);

  if (data && !data.enabled) return null;

  const agents = data?.agents || [];
  const activeCount = agents.filter(a => a.available).length;
  const totalResets = agents.reduce((sum, a) => {
    const rc = a.resetCredits;
    if (!rc) return sum;
    if (rc.items?.length) return sum + rc.items.reduce((s, c) => s + (c.expiresAt == null || c.expiresAt > now ? (c.count ?? 1) : 0), 0);
    return sum + rc.availableCount;
  }, 0);
  const soonestExpiry = agents
    .flatMap(a => a.resetCredits?.items || [])
    .map(c => c.expiresAt)
    .filter((t): t is number => t != null && t > now)
    .sort((a, b) => a - b)[0] ?? null;

  const subParts = !data ? ['Subscription quotas, reset windows and banked resets'] : [
    activeCount ? `${activeCount} of ${agents.length} reporting` : 'Subscription quotas for Claude Code, Codex and Antigravity',
    totalResets > 0 ? `${totalResets} banked ${totalResets === 1 ? 'reset' : 'resets'}${soonestExpiry != null && soonestExpiry - now <= 72 * 3600000 ? ` · next expires in ${until(soonestExpiry - now)}` : ''}` : null,
    data.updatedAt ? `checked ${ago(Math.max(0, now - data.updatedAt))}` : null,
  ].filter(Boolean);

  return (
    <Panel
      title="Usage limits"
      sub={subParts.join(' · ')}
      className="ai-limits-panel"
      action={
        <button className="button small" onClick={() => load(true)} disabled={loading} title="Refresh usage limits">
          <RefreshCw size={13} className={loading ? 'spin' : ''} /> Refresh
        </button>
      }
    >
      {error && !data ? (
        <Empty compact icon={AlertTriangle} title="Unable to load usage limits">{error}</Empty>
      ) : !data ? (
        <div className="ai-limits-grid count-3">
          {[0, 1, 2].map(i => <div className="ai-limit-card" key={i}><Skeleton h={148} /></div>)}
        </div>
      ) : !agents.length ? (
        <Empty compact icon={Gauge} title="No trackable AI services detected">Install and sign in to Claude Code, Codex or Antigravity to see subscription limits here.</Empty>
      ) : (
        <>
          <div className={`ai-limits-grid count-${agents.length}`}>
            {agents.map(a => <AgentLimitCard key={a.agent} a={a} now={now} />)}
          </div>
          <LimitsHistory agents={agents} />
        </>
      )}
    </Panel>
  );
}
