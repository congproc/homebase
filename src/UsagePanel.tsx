import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {AlertTriangle, ArrowDown, ArrowRight, ArrowUp, ArrowUpToLine, Check, ChevronRight, FolderOpen, FolderSearch, Info, ListChecks, Lock, RefreshCw, Square, Trash2, X} from 'lucide-react';
import {toast} from 'sonner';
import {Empty, Panel} from './components/panels';
import {ago, apiPost, bytes, copyText, getCached, levelColor, levelFor, setCached, since} from './lib/format';
import UsageDetail, {DeleteDialog, VERDICTS, announceDelete, type Categories} from './UsageDetail';
import UsageCleanup from './UsageCleanup';

type UNode = {n: string; k: 'dir' | 'file' | 'link' | 'other' | 'files' | 'mount' | 'locked' | 'more'; d: number; s: number; f: number; m: number; ch?: UNode[]; c?: number; e?: string; p?: 1; h?: 1; x?: number; o?: number; t?: string; g?: number; nw?: 1};
type ScanMeta = {scannedAt: number; durationMs: number; files: number; dirs: number; bytes: number; errors: number; vanished?: number; partial: boolean; previous?: {scannedAt: number; bytes: number} | null};
type Space = {percent: number; level: 'ok' | 'warn' | 'critical'; forecast: {perDay: number; daysLeft: number | null; days: number} | null; suggest?: {path: string; bytes: number; label: string}[]};
type MountInfo = {mount: string; fstype: string; source: string; total?: number; used?: number; available?: number; scan: ScanMeta | null; running: {startedAt: number; progress: {files: number; dirs: number; bytes: number; errors: number; path: string}} | null; lastError: string | null; space?: Space | null};
type TreeResponse = {mount: string; path: string; meta: ScanMeta | null; node: UNode | null; categories?: Categories};
type Rect = {x: number; y: number; w: number; h: number};
type ColorMode = 'category' | 'age' | 'type' | 'growth';
type SortKey = 'name' | 'size' | 'files' | 'newest';
type Sort = {key: SortKey; dir: 1 | -1};
type How = {add?: boolean; range?: boolean};
type Pick = (rel: string[], how?: How) => void;

const MODES: [ColorMode, string][] = [['category', 'Category'], ['age', 'Age'], ['growth', 'Growth'], ['type', 'Type']];
const DAY = 864e5, MiB = 1024 ** 2;
const AGES: [number, string, string][] = [[7 * DAY, 'under a week', '22%'], [30 * DAY, 'under a month', '38%'], [180 * DAY, 'under 6 months', '55%'], [365 * DAY, 'under a year', '72%'], [Infinity, 'over a year', '90%']];
const TYPES: Record<string, [string, string]> = {dir: ['Folder', 'var(--sky)'], file: ['File', 'var(--amber)'], files: ['Small files', '#6b6e76'], more: ['Smaller items', '#4d5057'], locked: ['Unreadable', 'var(--red)'], mount: ['Other filesystem', 'var(--violet)'], link: ['Link', '#6b6e76'], other: ['Other', '#6b6e76']};
const GROWTH: [string, string][] = [['New', 'var(--red)'], ['Grew a lot', 'color-mix(in srgb, var(--red) 70%, var(--surface-2, #1b1c20))'], ['Grew', 'color-mix(in srgb, var(--amber) 55%, var(--surface-2, #1b1c20))'], ['About the same', '#4d5057'], ['Shrank', 'color-mix(in srgb, var(--sky) 60%, var(--surface-2, #1b1c20))'], ['Not compared', '#33353b']];

const label = (n: UNode) => n.k === 'files' ? `${(n.x ?? n.f).toLocaleString()} smaller files` : n.k === 'more' ? `${(n.x ?? 0).toLocaleString()} smaller items` : n.n;
const fixed = (n: UNode) => n.k === 'locked' || n.k === 'mount' || n.k === 'more';
const growthStep = (n: UNode) => n.nw ? 0 : n.g == null ? 5 : n.g >= 1024 * MiB || (n.g > 0.25 * n.d && n.g > 50 * MiB) ? 1 : n.g >= 100 * MiB || (n.g > 0.02 * n.d && n.g > MiB) ? 2 : n.g < -MiB ? 4 : 3;
const signed = (v: number) => (v >= 0 ? '+' : '−') + bytes(Math.abs(v));
const age = (m: number, now: number) => m ? since(now - m) : '—';
const colorOf = (n: UNode, mode: ColorMode, now: number, cats?: Categories) => mode === 'type' || fixed(n) ? TYPES[n.k]?.[1] ?? '#6b6e76' : mode === 'growth' ? GROWTH[growthStep(n)][1] : mode === 'category' ? VERDICTS[(n.t && cats?.[n.t]?.verdict) || 'none'][1] : `color-mix(in srgb, var(--amber) ${AGES.find(([l]) => now - n.m < l)![2]}, var(--surface-2, #1b1c20))`;
const ink = (n: UNode, mode: ColorMode, now: number) => mode === 'type' || fixed(n) ? (['files', 'more', 'link', 'other'].includes(n.k) ? 'var(--text)' : '#121316') : mode === 'category' ? (n.t ? '#121316' : 'var(--text)') : mode === 'growth' ? (growthStep(n) <= 1 ? '#121316' : 'var(--text)') : AGES.findIndex(([l]) => now - n.m < l) >= 3 ? '#121316' : 'var(--text)';
const howOf = (e: React.MouseEvent | React.KeyboardEvent): How => ({add: e.ctrlKey || e.metaKey, range: e.shiftKey});
const findRel = (node: UNode, rel: string[]) => rel.reduce<UNode | undefined>((n, p) => n?.ch?.find(c => c.n === p), node);
const forecastText = (s?: Space | null) => {
  const f = s?.forecast; if (!f) return '';
  return f.daysLeft != null ? `Full in ~${Math.max(1, Math.round(f.daysLeft))} days` : Math.abs(f.perDay) < 10 * MiB ? 'Steady' : f.perDay > 0 ? `Growing ${bytes(f.perDay)}/day` : `Shrinking ${bytes(-f.perDay)}/day`;
};

export function squarify(values: number[], r: Rect): Rect[] {
  const total = values.reduce((a, v) => a + v, 0), out: Rect[] = [];
  if (!total || r.w <= 0 || r.h <= 0) return values.map(() => ({x: r.x, y: r.y, w: 0, h: 0}));
  const scale = (r.w * r.h) / total, areas = values.map(v => v * scale);
  let {x, y, w, h} = r, i = 0;
  const worst = (row: number[], side: number) => { const s = row.reduce((a, v) => a + v, 0), mx = Math.max(...row), mn = Math.min(...row); return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn)); };
  while (i < areas.length) {
    const side = Math.min(w, h), row = [areas[i]]; let j = i + 1;
    while (j < areas.length && worst([...row, areas[j]], side) <= worst(row, side)) row.push(areas[j++]);
    const sum = row.reduce((a, v) => a + v, 0);
    if (w >= h) { const cw = sum / h; let cy = y; for (const a of row) { out.push({x, y: cy, w: cw, h: a / cw}); cy += a / cw; } x += cw; w -= cw; }
    else { const ch = sum / w; let cx = x; for (const a of row) { out.push({x: cx, y, w: a / ch, h: ch}); cx += a / ch; } y += ch; h -= ch; }
    i = j;
  }
  return out;
}

function tiles(node: UNode): UNode[] {
  const ch = (node.ch || []).filter(c => c.d > 0), min = node.d * 0.005;
  const keep = ch.filter(c => c.d >= min && c.k !== 'more'), rest = ch.filter(c => c.d < min || c.k === 'more');
  if (rest.length) keep.push({n: '', k: 'more', d: rest.reduce((a, c) => a + c.d, 0), s: rest.reduce((a, c) => a + c.s, 0), f: rest.reduce((a, c) => a + c.f, 0), m: Math.max(...rest.map(c => c.m)), x: rest.reduce((a, c) => a + (c.k === 'more' || c.k === 'files' ? c.x ?? 1 : 1), 0)});
  return keep;
}

function Treemap({node, mode, now, cats, selected, select, open, hover, setHover}: {node: UNode; mode: ColorMode; now: number; cats?: Categories; selected: Set<string>; select: Pick; open: Pick; hover: string | null; setHover: (k: string | null) => void}) {
  const ref = useRef<HTMLDivElement>(null), [size, setSize] = useState({w: 0, h: 0});
  useLayoutEffect(() => { const el = ref.current; if (!el) return; const ro = new ResizeObserver(([e]) => setSize({w: e.contentRect.width, h: e.contentRect.height})); ro.observe(el); return () => ro.disconnect(); }, []);
  const layout = useMemo(() => {
    const top = tiles(node), rects = squarify(top.map(c => c.d), {x: 0, y: 0, w: size.w, h: size.h});
    return top.map((c, i) => {
      const r = rects[i], nestable = c.k === 'dir' && !!c.ch?.length && r.w > 70 && r.h > 46, inner = nestable ? tiles(c) : [];
      return {c, r, nestable, inner, innerRects: nestable ? squarify(inner.map(g => g.d), {x: 2, y: 18, w: r.w - 4, h: r.h - 20}) : []};
    });
  }, [node, size]);
  return <div className="treemap" ref={ref} role="list" aria-label="Disk usage treemap" onMouseLeave={() => setHover(null)}>
    {size.w > 0 && layout.map(({c, r, nestable, inner, innerRects}, i) => {
      const drill = c.k === 'dir', pickable = !!c.n;
      return <div key={c.k + c.n + i} role="listitem" className={`tm-tile kind-${c.k}${pickable ? ' pick' : ''}${nestable ? ' nested' : ''}${pickable && selected.has(c.n) ? ' selected' : ''}${pickable && hover === c.n ? ' hovered' : ''}`}
        style={{left: r.x, top: r.y, width: r.w, height: r.h, ...(nestable ? {} : {background: colorOf(c, mode, now, cats), color: ink(c, mode, now)})}}
        aria-label={`${label(c)}, ${bytes(c.d)} on disk`} onMouseEnter={() => setHover(pickable ? c.n : null)} onClick={pickable ? e => select([c.n], howOf(e)) : undefined} onDoubleClick={drill ? () => open([c.n]) : undefined}>
        {r.w > 46 && r.h > 18 && <span className="tm-label"><strong>{c.k === 'locked' && <Lock size={10} />}{label(c)}</strong>{(nestable || r.h > 34) && <small>{bytes(c.d)}</small>}</span>}
        {inner.map((g, j) => { const q = innerRects[j], gd = g.k === 'dir', gp = !!g.n;
          return <div key={g.k + g.n + j} className={`tm-tile inner kind-${g.k}${gp ? ' pick' : ''}${gp && selected.has(c.n + '/' + g.n) ? ' selected' : ''}${gp && hover === c.n + '/' + g.n ? ' hovered' : ''}`}
            style={{left: q.x, top: q.y, width: q.w, height: q.h, background: colorOf(g, mode, now, cats), color: ink(g, mode, now)}}
            onMouseEnter={e => { e.stopPropagation(); setHover(gp ? `${c.n}/${g.n}` : c.n); }} onMouseLeave={() => setHover(c.n)}
            onClick={e => { e.stopPropagation(); const h = howOf(e); select(gp ? [c.n, g.n] : [c.n], {add: h.add || h.range}); }} onDoubleClick={e => { e.stopPropagation(); if (gd) open([c.n, g.n]); else if (drill) open([c.n]); }}>
            {q.w > 46 && q.h > 16 && <span className="tm-label"><strong>{label(g)}</strong>{q.h > 30 && <small>{bytes(g.d)}</small>}</span>}</div>; })}
      </div>;
    })}
  </div>;
}

export default function UsagePanel({token, now, setupCommand, user}: {token?: string; now: number; setupCommand?: string; user?: string}) {
  const cachedStorage = getCached<{mounts: MountInfo[]}>('/api/storage');
  const [mounts, setMounts] = useState<MountInfo[] | null>(() => cachedStorage?.mounts ?? null);
  const [mount, setMount] = useState<string | null>(() => cachedStorage?.mounts[0]?.mount ?? null);
  const [path, setPath] = useState('/');
  const treeUrl = mount ? `/api/storage/tree?mount=${encodeURIComponent(mount)}&path=${encodeURIComponent(path)}&depth=2` : '';
  const [tree, setTree] = useState<TreeResponse | null>(() => treeUrl ? getCached<TreeResponse>(treeUrl) : null), [loading, setLoading] = useState(false), [mode, setMode] = useState<ColorMode>('category');
  const [sel, setSel] = useState<{at: string; items: string[]; focus: string | null; anchor: string | null} | null>(null), [selectMode, setSelectMode] = useState(false);
  const [batch, setBatch] = useState<string[] | null>(null), [hover, setHover] = useState<string | null>(null), [sort, setSort] = useState<Sort>({key: 'size', dir: -1});
  const [narrow, setNarrow] = useState(false), [view, setView] = useState<'map' | 'cleanup'>('map'), [version, setVersion] = useState(0), [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(60);
  const focusNext = useRef<string | 'first' | null>(null), keysRef = useRef<(e: KeyboardEvent) => void>(() => {}), panelRef = useRef<HTMLDivElement>(null), press = useRef<{timer?: ReturnType<typeof setTimeout>; fired?: boolean}>({});
  useEffect(() => { const onDoc = (e: KeyboardEvent) => keysRef.current(e); document.addEventListener('keydown', onDoc); return () => document.removeEventListener('keydown', onDoc); }, []);
  useLayoutEffect(() => { const el = panelRef.current; if (!el) return; const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < 860)); ro.observe(el); return () => ro.disconnect(); }, []);

  const refresh = useCallback(async () => {
    try { const r = await fetch('/api/storage'); if (r.ok) { const v = setCached('/api/storage', await r.json() as {mounts: MountInfo[]}); setMounts(v.mounts); setMount(m => m && v.mounts.some(x => x.mount === m) ? m : v.mounts[0]?.mount ?? null); } } catch { /* next poll */ }
  }, []);
  const current = mounts?.find(m => m.mount === mount) || null, running = !!current?.running, scannedAt = current?.scan?.scannedAt;
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => { if (!mounts?.some(m => m.running)) return; const t = setInterval(refresh, 1500); return () => clearInterval(t); }, [mounts, refresh]);
  useEffect(() => {
    if (!mount) return; let live = true;
    const cached = getCached<TreeResponse>(treeUrl);
    if (cached) setTree(cached); else setLoading(true);
    fetch(treeUrl)
      .then(async r => { const v = await r.json(); if (!r.ok) throw Error(v.error); return v as TreeResponse; })
      .then(v => { if (live) { setCached(treeUrl, v); setTree(v); } }).catch(e => { if (!live) return; if (path !== '/') { toast.error(e.message); setPath('/'); } else setTree(null); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [mount, path, treeUrl, scannedAt, version]);
  const shownPath = tree?.path;
  useEffect(() => {
    if (!shownPath) return;
    const bar = panelRef.current?.querySelector<HTMLElement>('.usage-toolbar'), r = bar?.getBoundingClientRect();
    if (r && (r.top < 60 || r.top > window.innerHeight * 0.6)) bar!.scrollIntoView({behavior: 'smooth', block: 'start'});
    const want = focusNext.current; if (!want) return; focusNext.current = null;
    requestAnimationFrame(() => { const rows = panelRef.current?.querySelectorAll<HTMLElement>('.usage-row.pick'); (want === 'first' ? rows?.[0] : [...(rows ?? [])].find(x => x.dataset.key === want))?.focus({preventScroll: true}); });
  }, [shownPath]);

  const act = async (action: 'scan' | 'cancel') => {
    if (!mount || !token) return; setBusy(true);
    try { await apiPost('/api/storage', token, {action, mount}); await refresh(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const parts = path.split('/').filter(Boolean), go = (to: string[]) => setPath('/' + to.join('/')), open = (rel: string[]) => go([...parts, ...rel]);
  const here = `${mount}:${path}`, cur = sel && sel.at === here ? sel : null, picked = cur?.items ?? [], pickedSet = new Set(picked), rel = cur?.focus ? cur.focus.split('/') : [];
  const node = tree?.node, cats = tree?.categories;
  const sorted = useMemo(() => {
    const ch = node?.ch || [], named = ch.filter(c => c.n), rest = ch.filter(c => !c.n);
    const val = (c: UNode) => sort.key === 'name' ? c.n.toLowerCase() : sort.key === 'size' ? c.d : sort.key === 'files' ? c.f : c.m;
    named.sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * sort.dir || b.d - a.d; });
    return [...named, ...rest];
  }, [node, sort]);
  const order = sorted.filter(c => c.n).map(c => c.n);
  const select: Pick = (r, how = {}) => {
    const key = r.join('/'), p = cur ?? {at: here, items: [], focus: null, anchor: null};
    if (how.range && p.anchor && order.includes(p.anchor) && order.includes(key)) {
      const [a, b] = [order.indexOf(p.anchor), order.indexOf(key)].sort((x, y) => x - y); setSel({...p, items: order.slice(a, b + 1), focus: key});
    } else if (how.add || how.range || selectMode) {
      if (p.items.includes(key)) { const items = p.items.filter(x => x !== key); setSel(items.length ? {...p, items, focus: items.at(-1)!, anchor: key} : null); }
      else { const outer = p.items.find(x => key.startsWith(x + '/')); if (outer) { toast.info(`Already included: it is inside ${outer.split('/').pop()}, which is selected`); return; }
        setSel({...p, items: [...p.items.filter(x => !x.startsWith(key + '/')), key], focus: key, anchor: key}); }
    } else setSel({at: here, items: [key], focus: key, anchor: key});
  };
  const focusRow = (key: string) => requestAnimationFrame(() => { const row = panelRef.current?.querySelector<HTMLElement>(`.usage-row[data-key="${CSS.escape(key)}"]`); row?.focus({preventScroll: true}); row?.scrollIntoView({block: 'nearest'}); });
  const move = (from: string | null, step: number | 'home' | 'end', how: {range?: boolean; only?: boolean}) => {
    if (!order.length) return;
    const i = from ? order.indexOf(from) : -1, j = step === 'home' ? 0 : step === 'end' ? order.length - 1 : Math.max(0, Math.min(order.length - 1, (i < 0 ? (step > 0 ? -1 : order.length) : i) + step));
    const key = order[j]; if (!how.only) select([key], {range: how.range}); focusRow(key);
  };
  const goUp = () => { if (!parts.length) return; const from = parts.at(-1)!, parent = '/' + parts.slice(0, -1).join('/'); setSel({at: `${mount}:${parent}`, items: [from], focus: from, anchor: from}); focusNext.current = from; setPath(parent); };
  const openByKey = (r: string[]) => { focusNext.current = 'first'; open(r); };
  const selectAll = () => order.length && setSel({at: here, items: order, focus: order.at(-1)!, anchor: order[0]});
  const clear = () => { setSel(null); setSelectMode(false); };
  const pickedBytes = picked.reduce((a, k) => a + (node ? findRel(node, k.split('/'))?.d ?? 0 : 0), 0);
  const fromMount = (key: string) => '/' + [...parts, ...key.split('/')].join('/');
  const absolute = (key: string) => (mount === '/' ? '' : mount) + fromMount(key);
  const show = (abs: string) => {
    const rp = (mount === '/' ? abs : abs.slice((mount || '').length)).split('/').filter(Boolean), parent = '/' + rp.slice(0, -1).join('/'), key = rp.at(-1)!;
    setPath(parent); setSel({at: `${mount}:${parent}`, items: [key], focus: key, anchor: key}); setView('map');
    requestAnimationFrame(() => panelRef.current?.scrollIntoView({behavior: 'smooth', block: 'start'}));
  };
  useLayoutEffect(() => {
    keysRef.current = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest?.('input, textarea, select, [contenteditable=true], [role=dialog]') || document.querySelector('[role=dialog]')) return;
      if (t !== document.body && !panelRef.current?.contains(t)) return;
      if (e.key === 'Escape' && (picked.length || selectMode)) { e.preventDefault(); clear(); }
      else if ((e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) && picked.length && token && view === 'map') { e.preventDefault(); setBatch(picked.map(fromMount)); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && view === 'map' && order.length) { e.preventDefault(); selectAll(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && view === 'map' && picked.length && !String(window.getSelection() ?? '')) { e.preventDefault(); copyText(picked.map(absolute).join('\n'), picked.length === 1 ? 'Path copied' : `${picked.length} paths copied`); }
      else if (((e.key === 'Backspace' && !e.metaKey && !e.ctrlKey) || (e.altKey && e.key === 'ArrowUp')) && view === 'map' && parts.length) { e.preventDefault(); goUp(); }
    };
  });

  if (mounts && !mounts.length) return <Panel title="Disk usage"><Empty icon={FolderSearch} title="No filesystems to scan">No mounted ext4, xfs, btrfs or similar filesystem was found.</Empty></Panel>;
  const scan = current?.scan, prog = current?.running?.progress;
  const sub = running && prog ? `Scanning… ${prog.files.toLocaleString()} files · ${bytes(prog.bytes)} so far` : scan ? `Scanned ${ago(now - scan.scannedAt)} · ${(scan.durationMs / 1000).toFixed(0)} s · ${scan.files.toLocaleString()} files` : 'Find the folders and files that take up space';
  const rows = sorted.slice(0, limit), maxRow = Math.max(1, ...sorted.map(c => c.d)), checks = selectMode || picked.length > 1;
  const head = (k: SortKey, text: string) => <span role="columnheader" aria-sort={sort.key === k ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}>
    <button className={`sort${sort.key === k ? ' on' : ''}`} onClick={() => setSort(sort.key === k ? {key: k, dir: (sort.dir * -1) as 1 | -1} : {key: k, dir: k === 'name' ? 1 : -1})}>{text}{sort.key === k && (sort.dir > 0 ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}</button></span>;
  const hNode = node && hover ? findRel(node, hover.split('/')) : null;
  const folded = sorted.find(c => c.k === 'more');

  return <Panel title="Disk usage" sub={sub} className="usage-panel" action={<div className="usage-actions">
    {mount && <div className="segmented usage-views" role="tablist" aria-label="View">{([['map', 'Map'], ['cleanup', 'Cleanup']] as const).map(([v, txt]) => <button key={v} role="tab" aria-selected={view === v} className={view === v ? 'selected' : ''} onClick={() => setView(v)}>{txt}</button>)}</div>}
    {running ? <button className="button small" disabled={busy} onClick={() => act('cancel')}><Square size={12} />Stop</button> : <button className={`button small${scan ? '' : ' primary'}`} disabled={busy || !mount || !token} onClick={() => act('scan')}><RefreshCw size={12} />{scan ? 'Rescan' : 'Scan'}</button>}
  </div>}>
    <div className="usage-body" ref={panelRef} onContextMenu={e => { if ((e.nativeEvent as PointerEvent).pointerType === 'touch' && (e.target as HTMLElement).closest('.usage-row.pick, .tm-tile.pick')) e.preventDefault(); }}
      onClick={e => { const t = e.target as HTMLElement; if (cur && !selectMode && !t.closest('button, a, input, .usage-row, .tm-tile, .usage-detail, .selection-bar, [role=dialog]') && t.closest('.usage-body, .usage-summary, .usage-legend, .usage-listbar, .usage-toolbar')) setSel(null); }}>
      {mounts && mounts.length > 1 && <div className="usage-mounts" role="tablist">{mounts.map(m => {
        const p = m.total ? Math.round((m.used ?? 0) / m.total * 100) : null, l = levelFor(p ?? 0, 80, 92);
        return <button key={m.mount} role="tab" title={`${m.mount} · ${m.fstype}${m.total ? ` · ${bytes(m.used)} of ${bytes(m.total)} used` : ''}`} aria-selected={m.mount === mount} className={m.mount === mount ? 'selected' : ''} onClick={() => { if (m.mount === mount) { setPath('/'); return; } setMount(m.mount); setPath('/'); setTree(null); }}>
          <span className="um-line"><span className="mono">{m.mount}</span><small>{m.total ? `${bytes(m.used)} / ${bytes(m.total)}` : m.fstype}{m.running ? ' · scanning' : ''}</small></span>
          {forecastText(m.space) && <small className={`usage-forecast level-${m.space?.level || 'ok'}`}>{forecastText(m.space)}</small>}
          {p != null && <span className="meter small"><span style={{width: `${p}%`, background: l === 'ok' ? 'var(--amber)' : levelColor[l]}} /></span>}
        </button>;
      })}</div>}
      {current?.space && current.space.level !== 'ok' && <div className={`space-banner level-${current.space.level}`} role="status"><AlertTriangle size={16} /><div>
        <strong>{current.mount} is {current.space.percent}% full{current.space.forecast?.daysLeft != null ? `, and fills up in about ${Math.max(1, Math.round(current.space.forecast.daysLeft))} days at ${bytes(current.space.forecast.perDay)}/day` : ''}.</strong>
        {current.space.suggest?.length ? <p>Biggest things to review: {current.space.suggest.map((x, i) => <span key={x.path}>{i ? ', ' : ''}<button className="link-button mono" onClick={() => show(x.path)}>{x.path.split('/').pop()}</button> {bytes(x.bytes)}</span>)}.</p> : <p>{current.scan ? 'See Cleanup for what can go.' : 'Scan it to see what takes the space.'}</p>}
      </div><button className="button small" onClick={() => setView('cleanup')}>Open Cleanup</button></div>}
      {current?.lastError && <div className="gpu-note">Last scan failed: {current.lastError}</div>}
      {running && prog && <div className="usage-progress"><span className="mono">{prog.path}</span><span>{prog.dirs.toLocaleString()} folders{prog.errors ? ` · ${prog.errors} unreadable` : ''}</span></div>}
      {view === 'cleanup' && mount && <UsageCleanup mount={mount} token={token} now={now} scannedAt={scannedAt} version={version} setupCommand={setupCommand} onShow={show} onChanged={() => setVersion(v => v + 1)} />}
      {view === 'map' && !node && !loading && !running && <Empty icon={FolderSearch} title="Not scanned yet">Scanning reads every folder on <span className="mono">{mount}</span> at low priority. It never changes anything and stays on this filesystem. Large drives can take a few minutes, and a spun-down hard drive will wake up.</Empty>}
      {view === 'map' && node && <>
        <div className="usage-toolbar">
          <nav className="usage-crumbs" aria-label="Folder">
            <button className="crumb-up" onClick={goUp} disabled={!parts.length} aria-label="Up one folder" title="Up one folder (Backspace)"><ArrowUpToLine size={13} /></button>
            <button onClick={() => go([])} className={parts.length ? '' : 'here'}>{mount}</button>
            {parts.map((p, i) => <span key={i}><ChevronRight size={12} /><button className={i === parts.length - 1 ? 'here' : ''} onClick={() => go(parts.slice(0, i + 1))}>{p}</button></span>)}
          </nav>
          <div className="segmented" role="group" aria-label="Colour by">{MODES.map(([m, txt]) => <button key={m} className={mode === m ? 'selected' : ''} onClick={() => setMode(m)}>{txt}</button>)}</div>
        </div>
        <div className="usage-summary"><strong>{bytes(node.d)}</strong><span className="dim">{node.f.toLocaleString()} files{node.m ? ` · newest change ${age(node.m, now)}` : ''}{current?.used && parts.length ? ` · ${(node.d / current.used * 100).toFixed(1)}% of used space` : ''}</span>
          {node.g != null && tree?.meta?.previous && <span className={`usage-growth ${node.g > MiB ? 'up' : node.g < -MiB ? 'down' : ''}`} title={`Compared with the scan of ${new Date(tree.meta.previous.scannedAt).toLocaleString()}`}>{node.nw ? 'new' : Math.abs(node.g) < MiB ? 'unchanged' : signed(node.g)} since the scan {ago(now - tree.meta.previous.scannedAt)}</span>}
          {node.p && <span className="usage-warn" title={`Some folders could not be read${scan?.partial ? ' or the scan stopped early' : ''}, so totals are lower than the real size.`}><AlertTriangle size={11} />incomplete</span>}</div>
        <div className="usage-main">
          <div className={`usage-map${loading ? ' loading' : ''}`} aria-busy={loading}>
            {node.ch?.length ? <Treemap node={node} mode={mode} now={now} cats={cats} selected={pickedSet} select={select} open={open} hover={hover} setHover={setHover} /> : <Empty compact icon={FolderSearch} title="Nothing large inside">{node.k === 'locked' ? 'This folder could not be read.' : 'Everything here is under 1 MB.'}</Empty>}
            <div className="usage-legend">
              {mode === 'age' ? <><span className="dim">Newest change:</span>{AGES.map(([, txt, p]) => <span key={txt}><i style={{background: `color-mix(in srgb, var(--amber) ${p}, var(--surface-2, #1b1c20))`}} />{txt}</span>)}</>
                : mode === 'growth' ? (tree?.meta?.previous ? GROWTH.slice(0, 5).map(([txt, c]) => <span key={txt}><i style={{background: c}} />{txt}</span>) : <span className="dim">Rescan later to compare: growth is measured against the previous scan.</span>)
                : mode === 'category' ? Object.entries(VERDICTS).map(([k, [txt, c]]) => <span key={k}><i style={{background: c}} />{txt}</span>)
                : ['dir', 'file', 'files', 'locked', 'mount'].map(k => <span key={k}><i style={{background: TYPES[k][1]}} />{TYPES[k][0]}</span>)}
              {hNode ? <span className="usage-status usage-hover" aria-live="off" title={hover + (hNode.k === 'dir' ? '/' : '')}><span className="mono">{hover}{hNode.k === 'dir' ? '/' : ''}</span><span className="uh-stats">{bytes(hNode.d)}{node.d ? ` · ${(hNode.d / node.d * 100).toFixed(1)}%` : ''}{hNode.f > 1 ? ` · ${hNode.f.toLocaleString()} files` : ''}{hNode.m ? ` · ${age(hNode.m, now)}` : ''}{hNode.t && cats?.[hNode.t] ? ` · ${cats[hNode.t].label}` : ''}</span></span>
                : <span className="dim usage-status usage-hint">Area is space on disk · double-click a folder to open it</span>}
            </div>
          </div>
          {mount && (picked.length > 1 ? (() => {
            const sRows = picked.map(k => ({k, n: findRel(node, k.split('/'))})).sort((a, b) => (b.n?.d ?? 0) - (a.n?.d ?? 0));
            return <aside className="usage-detail selection-summary">
              <div className="ud-head"><div><small className="dim">Selected</small><strong>{picked.length} items</strong></div><div className="ud-head-actions"><button className="icon-button" aria-label="Clear selection" onClick={clear}><X size={14} /></button></div></div>
              <p className="ss-total"><strong>{bytes(pickedBytes)}</strong> <span className="dim">· {sRows.reduce((a, r) => a + (r.n?.f ?? 0), 0).toLocaleString()} files</span></p>
              <ul className="ss-list">{sRows.map(({k, n}) => <li key={k}><i style={{background: n ? TYPES[n.k]?.[1] : undefined}} /><span className="mono" title={k}>{k}{n?.k === 'dir' ? '/' : ''}</span><span className="dim">{n ? bytes(n.d) : '—'}</span><button className="icon-button" aria-label={`Remove ${k} from the selection`} onClick={() => select(k.split('/'), {add: true})}><X size={12} /></button></li>)}</ul>
              {token && <button className="button small danger-outline ud-delete" onClick={() => setBatch(picked.map(fromMount))}><Trash2 size={12} />Delete {picked.length} items…</button>}
              <p className="dim ud-small">Each item is checked again before anything is deleted; any that can’t go are listed and left alone.</p>
            </aside>;
          })() : <UsageDetail mount={mount} path={'/' + [...parts, ...rel].join('/')} parentSize={rel.length ? node.d : null} now={now} scannedAt={scannedAt}
            onOpen={rel.length && findRel(node, rel)?.k === 'dir' ? () => open(rel) : undefined} onClose={rel.length ? clear : undefined} token={token} user={user} onDeleted={() => { clear(); setVersion(v => v + 1); }} />)}
        </div>
        <div className="usage-listbar">{selectMode ? <><button className="button small" onClick={() => setSelectMode(false)}><Check size={12} />Done</button><button className="button small" onClick={selectAll}>Select all</button><span className="dim">Tap items to add or remove them.</span></>
          : <><button className="button small" onClick={() => setSelectMode(true)}><ListChecks size={12} />Select</button><span className="dim usage-keys">Ctrl-click to add, Shift-click for a range, Ctrl+A for all, Esc to clear.</span></>}</div>
        <div className={`usage-list${checks ? ' checking' : ''}`} role="table" aria-label="Largest items" aria-multiselectable="true" onClick={e => { if (e.target === e.currentTarget && picked.length && !selectMode) setSel(null); }} onMouseLeave={() => setHover(null)}>
          <div className="usage-row head" role="row">{head('name', 'Name')}{head('size', 'Size')}<span role="columnheader">Share</span>{head('files', 'Files')}{head('newest', 'Changed')}<span /></div>
          {rows.map((c, i) => {
            const drill = c.k === 'dir', pickable = !!c.n, cat = c.t ? cats?.[c.t] : undefined, on = pickable && pickedSet.has(c.n);
            const endPress = () => clearTimeout(press.current.timer);
            return <div key={c.k + c.n + i} role="row" data-key={pickable ? c.n : undefined} aria-selected={pickable ? on : undefined}
              className={`usage-row kind-${c.k}${pickable ? ' pick' : ''}${on ? ' selected' : ''}${pickable && (hover === c.n || hover?.startsWith(c.n + '/')) ? ' hovered' : ''}`} tabIndex={pickable ? 0 : undefined}
              onMouseEnter={() => setHover(pickable ? c.n : null)} onClick={pickable ? e => { if (press.current.fired) { press.current.fired = false; return; } select([c.n], howOf(e)); } : undefined} onDoubleClick={drill ? () => openByKey([c.n]) : undefined}
              onPointerDown={pickable ? e => { if (e.pointerType === 'touch') { press.current.fired = false; press.current.timer = setTimeout(() => { press.current.fired = true; navigator.vibrate?.(15); setSelectMode(true); select([c.n], {add: true}); }, 500); } } : undefined}
              onPointerUp={endPress} onPointerLeave={endPress} onPointerCancel={endPress}
              onKeyDown={pickable ? e => {
                const how = {range: e.shiftKey, only: e.ctrlKey || e.metaKey};
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(c.n, e.key === 'ArrowDown' ? 1 : -1, how); }
                else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); move(c.n, e.key === 'Home' ? 'home' : 'end', how); }
                else if (e.key === 'Enter' && drill && !e.shiftKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); openByKey([c.n]); }
                else if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); select([c.n], {add: e.key === ' ' || e.ctrlKey || e.metaKey, range: e.shiftKey}); }
              } : undefined}>
              <span className="name">{checks && <span className={`row-check${on ? ' on' : ''}`} aria-hidden="true">{on && <Check size={11} />}</span>}<i style={{background: TYPES[c.k]?.[1]}} />{c.k === 'locked' && <Lock size={11} />}<span className={c.n ? 'mono' : 'dim'}>{label(c)}{drill ? '/' : ''}</span>
                {cat && <small className="usage-cat" style={{color: VERDICTS[cat.verdict][1]}}>{cat.label}</small>}{c.h && <small className="dim">hardlink</small>}</span>
              <span>{bytes(c.d)}</span>
              <span className="share"><span className="meter small"><span style={{width: `${Math.max(1, c.d / maxRow * 100)}%`}} /></span>{node.d ? `${(c.d / node.d * 100).toFixed(1)}%` : ''}</span>
              <span>{c.f ? c.f.toLocaleString() : '—'}</span>
              <span title={c.m ? new Date(c.m).toLocaleString() : undefined}>{age(c.m, now)}</span>
              <span className="open">{drill && <button className="icon-button" aria-label={`Open ${c.n}`} tabIndex={-1} onClick={e => { e.stopPropagation(); openByKey([c.n]); }}><ArrowRight size={13} /></button>}</span>
            </div>;
          })}
          {sorted.length > rows.length && <div className="usage-row more" role="row"><button className="button small" onClick={() => setLimit(sorted.length)}>Show all {sorted.length.toLocaleString()} loaded items</button></div>}
          {folded && <div className="usage-row more dim" role="row"><span>Only the largest {sorted.filter(c => c.n).length} are listed one by one; {folded.x?.toLocaleString()} smaller entries ({bytes(folded.d)}) are combined in the last row.</span></div>}
        </div>
        {(picked.length > 1 || selectMode || (narrow && picked.length === 1)) && <div className="selection-bar" role="region" aria-label="Selection">
          {picked.length === 1 && !selectMode ? <><strong className="mono sb-name" title={picked[0]}>{picked[0].split('/').pop()}</strong><span className="dim">{bytes(pickedBytes)}</span></> : <><strong>{picked.length} selected</strong><span className="dim">{bytes(pickedBytes)}</span></>}
          <span className="spacer" />
          {picked.length === 1 && !selectMode && <>{findRel(node, picked[0].split('/'))?.k === 'dir' && <button className="button small" onClick={() => open(picked[0].split('/'))} aria-label="Open" title="Open"><FolderOpen size={12} /><span className="bl">Open</span></button>}
            <button className="button small" onClick={() => panelRef.current?.querySelector('.usage-detail')?.scrollIntoView({behavior: 'smooth', block: 'start'})} aria-label="Details" title="Details"><Info size={12} /><span className="bl">Details</span></button></>}
          <button className="button small" onClick={clear} aria-label="Clear selection" title="Clear selection (Esc)"><X size={12} /><span className="bl">Clear</span></button>
          <button className="button small danger-outline" disabled={!picked.length || !token} onClick={() => setBatch(picked.map(fromMount))}><Trash2 size={12} />Delete…</button>
        </div>}
        {batch && token && mount && <DeleteDialog mount={mount} paths={batch} token={token} user={user} now={now} onClose={() => { setBatch(null); if (cur?.focus) focusRow(cur.focus); }}
          onDone={r => { setBatch(null); announceDelete(r, batch.length === 1 ? batch[0].split('/').pop()! : `${batch.length} items`); clear(); focusNext.current = 'first'; setVersion(v => v + 1); }} />}
      </>}
    </div>
  </Panel>;
}
