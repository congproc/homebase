import {useCallback, useEffect, useState} from 'react';
import {Copy, Cpu, Map as MapIcon, RefreshCw, RotateCcw, ShieldCheck, Sparkles, Trash2} from 'lucide-react';
import {toast} from 'sonner';
import {Dialog, DialogContent, DialogDescription, DialogTitle, SetupCommand, useConfirm} from './components/ui';
import {Empty} from './components/panels';
import {ago, apiPost, bytes, copyText, since} from './lib/format';
import {VERDICTS, type Verdict} from './UsageDetail';

type Tool = {id: string; label: string; about: string; command: string; root: boolean; category: string; perItem: boolean; available: boolean; runnable: boolean; bytes: number; detail: string | null; items?: {name: string; bytes: number; modified: number | null}[]};
type Candidate = {path: string; kind: string; category: string; label: string; verdict: Verdict; hint: string; bytes: number; files: number; newest: number | null; reason: string; tool: string | null; inUse: boolean};
type Group = {category: string; label: string; verdict: Verdict; bytes: number; count: number};
type Growth = {since: number; total: number; items: {path: string; kind: string; growth: number; bytes: number; isNew: boolean; newest: number | null}[]};
type DeletedOpen = {items: {pid: number; name: string; path: string; bytes: number}[]; total: number; hidden: number};
type Gap = {fsUsed: number; scanned: number; errors: number; stoppedEarly: boolean; at: number};
type Cleanup = {home?: string; tools: Tool[]; candidates: {items: Candidate[]; groups: Group[]; more: number; scanned: boolean}; growth: Growth | null; deletedOpen: DeletedOpen; gap: Gap | null};
type TrashItem = {id: string; original: string; dir: string; name: string; at: number; bytes: number; files: number; mount: string};

const TOP = 10, DESTRUCTIVE = new Set(['trash', 'ollama', 'docker-images', 'snaps']);
const short = (p: string, h?: string, max = 72) => { const s = h && p.startsWith(h + '/') ? '~' + p.slice(h.length) : p; return s.length <= max ? s : s.slice(0, 26) + '…' + s.slice(-(max - 27)); };

export default function UsageCleanup({mount, token, now, scannedAt, version = 0, setupCommand, onShow, onChanged}: {
  mount: string; token?: string; now: number; scannedAt?: number; version?: number; setupCommand?: string; onShow: (path: string) => void; onChanged?: () => void;
}) {
  const [data, setData] = useState<{key: string; value?: Cleanup; error?: string} | null>(null);
  const [busy, setBusy] = useState<string | null>(null), [tick, setTick] = useState(0), [showAll, setShowAll] = useState(false);
  const ask = useConfirm(), key = `${mount}:${scannedAt}:${tick}:${version}`;
  useEffect(() => {
    let live = true;
    fetch(`/api/storage/cleanup?mount=${encodeURIComponent(mount)}${tick ? '&refresh=1' : ''}`).then(async r => { const v = await r.json(); if (!r.ok) throw Error(v.error); return v as Cleanup; })
      .then(value => { if (live) setData({key, value}); }, e => { if (live) setData({key, error: (e as Error).message}); });
    return () => { live = false; };
  }, [mount, key, tick]);
  const refresh = useCallback(() => setTick(t => t + 1), []);
  async function run(tool: Tool, arg?: string) {
    if (!token) return;
    const what = arg ? `${tool.label}: ${arg}` : tool.label, size = arg ? tool.items?.find(i => i.name === arg)?.bytes : tool.bytes;
    if (!(await ask({title: arg ? `Remove ${arg}?` : `${tool.label}?`, destructive: DESTRUCTIVE.has(tool.id), confirm: arg ? 'Remove model' : 'Clean up',
      body: <><p>{tool.about}</p>{size ? <p>Expected to free about <strong>{bytes(size)}</strong>.</p> : null}<p className="dim">Runs <code>{arg ? tool.command.replace('<model>', arg) : tool.command}</code>.</p></>}))) return;
    setBusy(tool.id + (arg ?? ''));
    try {
      const v = await apiPost<{freed?: number; output?: string}>('/api/storage', token, {action: 'cleanup', tool: tool.id, ...(arg ? {arg} : {})});
      toast.success(`${what}: done`, {description: v.freed != null ? `${bytes(v.freed)} freed` : v.output?.slice(0, 200)}); refresh();
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  }
  const value = data?.key === key ? data.value : undefined, error = data?.key === key ? data.error : undefined;
  if (error) return <Empty compact icon={Sparkles} title="Cleanup suggestions unavailable">{error}</Empty>;
  if (!value) return <p className="dim usage-loading">Measuring what can be cleaned…</p>;
  const {tools, candidates, growth, deletedOpen, gap} = value, MB = 1024 ** 2;
  const useful = tools.filter(t => t.available && t.bytes >= MB), idle = tools.filter(t => t.available && t.bytes < MB);
  const toolReady = new Set(useful.map(t => t.id)), items = candidates.items.filter(i => !i.tool || !toolReady.has(i.tool));
  const total = useful.reduce((a, t) => a + t.bytes, 0), missing = gap ? gap.fsUsed - gap.scanned : 0;
  return <div className="cleanup">
    <section>
      <div className="cleanup-head"><div><h4>Cleanups by each tool</h4><p className="dim">The tool’s own command, so nothing it manages gets broken.{total ? <> About <strong>{bytes(total)}</strong> can be freed this way.</> : null}</p></div>
        <button className="button small" onClick={refresh}><RefreshCw size={12} />Measure again</button></div>
      {useful.some(t => t.root && !t.runnable) && <div className="setup-notice compact"><ShieldCheck size={18} /><div><strong>Allow the system cleanups from here</strong>
        <p>APT, journal and snap cleanups need root. Run the administrator setup again: it adds a rule for exactly these three commands. Until then, copy the command and run it yourself.</p>
        {setupCommand && <SetupCommand command={setupCommand} />}</div></div>}
      {useful.length ? <div className="cleanup-tools">{useful.map(t => t.perItem ? <div key={t.id} className="cleanup-tool wide">
        <div className="ct-main"><strong>{t.label}</strong><p className="dim">{t.about}</p></div>
        <ul className="ct-items">{(t.items || []).map(m => <li key={m.name}><span className="mono">{m.name}</span><span>{bytes(m.bytes)}</span><span className="dim">{m.modified ? `pulled ${ago(now - m.modified)}` : ''}</span>
          <button className="button small danger-outline" disabled={!!busy || !t.runnable} onClick={() => run(t, m.name)}>{busy === t.id + m.name ? 'Removing…' : 'Remove'}</button></li>)}</ul></div>
        : <div key={t.id} className="cleanup-tool"><div className="ct-main"><strong>{t.label}</strong><p className="dim">{t.about}</p>{t.detail && <p className="dim ct-detail" title={t.detail}>{t.detail}</p>}</div>
          <div className="ct-side"><span className="ct-bytes">≈ {bytes(t.bytes)}</span>{t.runnable ? <button className="button small" disabled={!!busy} onClick={() => run(t)}>{busy === t.id ? 'Working…' : 'Clean up'}</button>
            : <button className="button small" onClick={() => copyText(t.command, 'Command copied')} title={t.command}><Copy size={12} />Copy command</button>}</div></div>)}</div>
        : <p className="dim">Nothing for the package tools to clean right now.</p>}
      {idle.length > 0 && <p className="dim cleanup-idle">Already clean: {idle.map(t => t.label.replace(/^(Clean|Clear|Remove|Empty) (the )?/i, '')).join(', ')}.</p>}
    </section>
    {growth && <section>
      <div className="cleanup-head"><div><h4>Grew since the previous scan</h4><p className="dim">Compared with the scan {ago(now - growth.since)}: {Math.abs(growth.total) < MB ? 'about the same overall' : `${growth.total > 0 ? '+' : '−'}${bytes(Math.abs(growth.total))} overall`}.</p></div></div>
      {growth.items.length ? <div className="cleanup-list">{growth.items.map(g => <div key={g.path} className="cleanup-item">
        <i className="ci-dot" style={{background: g.isNew ? 'var(--red)' : 'var(--amber)'}} />
        <div className="ci-main"><span className="mono ci-path" title={g.path}>{short(g.path, value.home)}</span><span className="dim ci-reason">{g.isNew ? 'new' : 'grew'} · now {bytes(g.bytes)}{g.newest ? ` · last change ${since(now - g.newest)}` : ''}</span></div>
        <span className="ci-bytes growth-up">+{bytes(g.growth)}</span><button className="button small" onClick={() => onShow(g.path)}><MapIcon size={12} />Show</button></div>)}</div> : <p className="dim">Nothing grew by more than 100 MB.</p>}
    </section>}
    <section>
      <div className="cleanup-head"><div><h4>Worth reviewing</h4><p className="dim">Ranked by size, how safe the category is, and how long since anything inside changed. Recently changed folders rank lower.</p></div></div>
      {!candidates.scanned ? <p className="dim">Scan this filesystem to get suggestions.</p> : <>
        {candidates.groups.length > 0 && <div className="cleanup-groups">{candidates.groups.map(g => <span key={g.category} title={`${g.count} item${g.count === 1 ? '' : 's'}`}><i style={{background: VERDICTS[g.verdict][1]}} />{g.label}<strong>{bytes(g.bytes)}</strong></span>)}</div>}
        {items.length ? <div className="cleanup-list">{items.slice(0, showAll ? items.length : TOP).map(c => <div key={c.path} className="cleanup-item">
          <i className="ci-dot" style={{background: VERDICTS[c.verdict][1]}} />
          <div className="ci-main"><span className="mono ci-path" title={c.path}>{short(c.path, value.home)}</span>
            <span className="dim ci-reason">{c.reason}{c.inUse && <span className="ci-inuse"><Cpu size={11} />open in a running program</span>}</span></div>
          <span className="ci-bytes">{bytes(c.bytes)}</span><button className="button small" onClick={() => onShow(c.path)} title="Show it in the map with its details"><MapIcon size={12} />Show</button></div>)}</div> : <p className="dim">Nothing large stands out.</p>}
        {items.length > TOP && <button className="button small show-more" onClick={() => setShowAll(v => !v)}>{showAll ? 'Show the top 10' : `Show all ${items.length}`}</button>}
        {candidates.more > 0 && (showAll || items.length <= TOP) && <p className="dim cleanup-idle">And {candidates.more} smaller items.</p>}
        <p className="dim cleanup-idle">Use Show to open an item with its details, then Delete… there. Deleting moves it to the trash first.</p>
      </>}
    </section>
    {(gap || deletedOpen.items.length > 0) && <section>
      <div className="cleanup-head"><div><h4>Space the map can’t see</h4>
        {gap && <p className="dim">When it was scanned {ago(now - gap.at)}, the filesystem reported {bytes(gap.fsUsed)} used and the scan found {bytes(gap.scanned)}{missing > 64 * MB ? <>: <strong>{bytes(missing)}</strong> is not in the map.</> : '. Nearly everything is accounted for.'}</p>}</div></div>
      {gap && missing > 64 * MB && <ul className="hidden-causes">
        {gap.errors > 0 && <li><strong>{gap.errors.toLocaleString()} folders the dashboard user can’t read</strong> (other users’ and system folders). Their contents are not counted.</li>}
        {deletedOpen.total > MB && <li><strong>{bytes(deletedOpen.total)} in deleted files still open</strong> (below). Restarting the program releases it.</li>}
        <li>Filesystem metadata and journal, and on btrfs/ZFS, snapshots. These are not files.</li>
        {gap.stoppedEarly && <li>The scan ran out of time, so part of the tree was not read.</li>}</ul>}
      {deletedOpen.items.length > 0 && <><p className="dim cleanup-idle">Deleted files still held open by a running program keep their space until it closes them. Restarting that program or its service frees it.</p>
        <div className="cleanup-list">{deletedOpen.items.map(d => <div key={`${d.pid}:${d.path}`} className="cleanup-item"><i className="ci-dot" style={{background: 'var(--violet)'}} />
          <div className="ci-main"><span className="mono ci-path" title={d.path}>{short(d.path, value.home)} <span className="dim">(deleted)</span></span><span className="dim ci-reason">held by {d.name} · PID {d.pid}</span></div>
          <span className="ci-bytes">{bytes(d.bytes)}</span><span /></div>)}</div></>}
      {deletedOpen.hidden > 0 && <p className="dim cleanup-idle">{deletedOpen.hidden} processes of other users (root, services) can’t be checked without root, so their deleted-but-open files are not listed.</p>}
    </section>}
    <TrashList token={token} now={now} version={version} onChanged={onChanged} home={value.home} />
  </div>;
}

function TrashList({token, now, version, onChanged, home}: {token?: string; now: number; version: number; onChanged?: () => void; home?: string}) {
  const [data, setData] = useState<{items: TrashItem[]; days: number} | null>(null), [busy, setBusy] = useState<string | null>(null), [tick, setTick] = useState(0);
  const [purging, setPurging] = useState<TrashItem | null>(null), [password, setPassword] = useState(''), [err, setErr] = useState('');
  useEffect(() => { let live = true; fetch('/api/storage/trash').then(r => r.ok ? r.json() : null).then(v => { if (live && v) setData(v); }).catch(() => {}); return () => { live = false; }; }, [version, tick]);
  async function act(e: TrashItem, action: 'trash-restore' | 'trash-purge', pw?: string) {
    if (!token) return; setBusy(e.id);
    try {
      const v = await apiPost<{freed?: number}>('/api/storage', token, {action, id: e.id, ...(pw ? {password: pw} : {})});
      toast.success(action === 'trash-restore' ? 'Restored' : 'Deleted for good', {description: action === 'trash-restore' ? `Back at ${short(e.original, home)}. Rescan to see it in the map.` : v.freed != null ? `${bytes(v.freed)} freed` : undefined});
      setTick(t => t + 1); setPurging(null); setPassword(''); setErr(''); onChanged?.();
    } catch (er) { if (action === 'trash-purge') { setErr((er as Error).message); setPassword(''); } else toast.error((er as Error).message); } finally { setBusy(null); }
  }
  if (!data?.items.length) return null;
  const total = data.items.reduce((a, e) => a + e.bytes, 0);
  return <section>
    <div className="cleanup-head"><div><h4>Trash</h4><p className="dim">Moved here from this dashboard: {bytes(total)}, still using space until deleted.{data.days ? ` Each item is deleted for good ${data.days} days after it was moved.` : ''}</p></div></div>
    <div className="cleanup-list">{data.items.map(e => {
      const left = data.days ? Math.max(0, Math.ceil((e.at + data.days * 864e5 - now) / 864e5)) : null;
      return <div key={e.id} className="cleanup-item trash-item"><Trash2 size={13} className="dim" />
        <div className="ci-main"><span className="mono ci-path" title={e.original}>{short(e.original, home)}</span><span className="dim ci-reason">moved {ago(now - e.at)}{left != null ? ` · deleted for good in ${left} day${left === 1 ? '' : 's'}` : ''}</span></div>
        <span className="ci-bytes">{bytes(e.bytes)}</span>
        <span className="trash-actions"><button className="button small" disabled={!!busy} onClick={() => act(e, 'trash-restore')}><RotateCcw size={12} />Restore</button>
          <button className="button small danger-outline" disabled={!!busy} onClick={() => { setPurging(e); setPassword(''); setErr(''); }}>Delete now</button></span></div>;
    })}</div>
    {purging && <Dialog open onOpenChange={o => { if (!o && !busy) setPurging(null); }}><DialogContent className="delete-dialog">
      <DialogTitle>Delete it for good?</DialogTitle>
      <DialogDescription asChild><div className="confirm-body"><p className="mono dd-path">{short(purging.original, home)}</p><p>{bytes(purging.bytes)} · cannot be undone.</p></div></DialogDescription>
      <form onSubmit={e => { e.preventDefault(); if (password && !busy) act(purging, 'trash-purge', password); }} className="dd-form">
        <div className="dd-password"><label htmlFor="purge-password">Server account password</label>
          <input id="purge-password" type="password" autoComplete="current-password" autoFocus value={password} disabled={!!busy} onChange={e => { setPassword(e.target.value); setErr(''); }} aria-invalid={!!err} />
          <p className="form-help">Required for every permanent delete. Checked on the server, never stored.</p></div>
        {err && <p className="form-help form-error" role="alert">{err}</p>}
        <div className="dialog-actions"><button type="button" className="button" onClick={() => setPurging(null)} disabled={!!busy}>Cancel</button>
          <button type="submit" className="button destructive" disabled={!!busy || !password}>{busy ? 'Deleting…' : 'Delete permanently'}</button></div>
      </form>
    </DialogContent></Dialog>}
  </section>;
}
