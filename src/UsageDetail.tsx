import {useEffect, useRef, useState} from 'react';
import {AlertTriangle, ArrowRight, Ban, Check, Cpu, GitBranch, Package, Trash2, X} from 'lucide-react';
import {toast} from 'sonner';
import {Dialog, DialogContent, DialogDescription, DialogTitle} from './components/ui';
import {ago, apiPost, bytes, since} from './lib/format';

export type Verdict = 'safe' | 'review' | 'keep';
export type Categories = Record<string, {label: string; verdict: Verdict; hint: string}>;
export const VERDICTS: Record<Verdict | 'none', [string, string]> = {
  safe: ['Safe to clean', 'var(--lime)'], review: ['Review', 'var(--amber)'], keep: ['Keep / use its tool', 'var(--pink)'], none: ['Uncategorised', '#5b5e66'],
};
export type DeleteResult = {mode: 'trash' | 'permanent'; done: number; failed: number; results: {path: string; ok: boolean; error?: string}[]; freed?: number | null};
export function announceDelete(r: DeleteResult, label: string) {
  if (!r.done) return;
  const what = r.done === 1 && !r.failed ? label : `${r.done} item${r.done === 1 ? '' : 's'}`;
  toast.success(r.mode === 'trash' ? `${what} moved to the trash` : `${what} deleted`, {description: [
    r.mode === 'trash' ? 'Frees space once the trash is emptied. Restore from Cleanup → Trash.' : r.freed != null ? `${bytes(r.freed)} freed` : '',
    r.failed ? `${r.failed} could not be deleted.` : ''].filter(Boolean).join(' ') || undefined});
}

/* ---------- DeleteDialog ---------- */
type Checked = {path: string; name: string; kind: string; bytes: number; files: number; newest: number | null; blocked: string[]; warnings: string[]; partial: boolean; trash: {available: boolean; location?: string; error?: string} | null};
type Prepared = {id: string | null; items: Checked[]; merged: number; total: {bytes: number; files: number; count: number}; blockedCount: number; trash: {available: boolean}; needsPassword: {trash: boolean; permanent: boolean}; trashDays: number};
const baseName = (p: string) => p.split('/').filter(Boolean).pop() || p;

export function DeleteDialog({mount, paths, token, user, now, onClose, onDone}: {mount: string; paths: string[]; token: string; user?: string; now: number; onClose: () => void; onDone: (r: DeleteResult) => void}) {
  const [prep, setPrep] = useState<Prepared | null>(null), [error, setError] = useState(''), [mode, setMode] = useState<'trash' | 'permanent'>('trash');
  const [password, setPassword] = useState(''), [busy, setBusy] = useState(false), [partial, setPartial] = useState<DeleteResult | null>(null);
  const pw = useRef<HTMLInputElement>(null), key = paths.join('\n');
  useEffect(() => {
    let live = true;
    apiPost<Prepared>('/api/storage', token, {action: 'delete-prepare-many', mount, paths: key.split('\n')}).then(p => {
      if (!live) return; setPrep(p); if (!p.trash.available) setMode('permanent');
    }, e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [mount, key, token]);
  const needsPw = !!prep && prep.needsPassword[mode];
  async function submit(e: React.FormEvent) {
    e.preventDefault(); if (!prep?.id || busy || (needsPw && !password)) return;
    setBusy(true); setError('');
    try {
      const r = await apiPost<DeleteResult>('/api/storage', token, {action: 'delete-many', id: prep.id, mode, ...(needsPw ? {password} : {})});
      if (r.failed) setPartial(r); else onDone(r);
    } catch (err) {
      const msg = (err as Error).message; setError(msg); setPassword('');
      if (/password/i.test(msg)) { if (!needsPw) setPrep(p => p && {...p, needsPassword: {...p.needsPassword, [mode]: true}}); requestAnimationFrame(() => pw.current?.focus()); }
      else setPrep(p => p && {...p, id: null});
    } finally { setBusy(false); }
  }
  const single = paths.length === 1 && prep?.items.length === 1 ? prep.items[0] : null;
  const allBlocked = !!prep && !prep.id && !error && prep.blockedCount === prep.items.length;
  const title = partial ? `${partial.done} of ${partial.done + partial.failed} ${partial.mode === 'trash' ? 'moved to the trash' : 'deleted'}`
    : allBlocked ? (single ? 'This can’t be deleted' : 'None of these can be deleted')
    : single ? `Delete ${single.name}?` : prep ? `Delete ${prep.total.count} item${prep.total.count === 1 ? '' : 's'}?` : `Delete ${paths.length === 1 ? baseName(paths[0]) : `${paths.length} items`}?`;
  const dir = (k: string) => k === 'dir' || k === 'locked', close = () => { if (partial) onDone(partial); else onClose(); };
  return <Dialog open onOpenChange={o => { if (!o && !busy) close(); }}><DialogContent className="delete-dialog">
    <DialogTitle>{title}</DialogTitle>
    <DialogDescription asChild><div className="confirm-body">
      {!prep && !error && <p className="dim">Checking {paths.length === 1 ? 'it' : `${paths.length} items`}…</p>}
      {partial ? <ul className="dd-results">{partial.results.map(r => <li key={r.path} className={r.ok ? 'ok' : 'no'}>{r.ok ? <Check size={13} /> : <Ban size={13} />}<span className="mono">{baseName(r.path)}</span>{!r.ok && <span>{r.error}</span>}</li>)}</ul>
      : single ? <>
          <p className="mono dd-path">{single.path}</p>
          <p>{bytes(single.bytes)}{dir(single.kind) ? ` · ${single.files.toLocaleString()} files` : ''}{single.newest ? ` · last changed ${ago(now - single.newest)}` : ''}{single.partial && <span className="dim"> · some folders inside could not be read, so it may be larger</span>}</p>
          {single.blocked.length > 0 && <ul className="dd-blocked">{single.blocked.map(b => <li key={b}><Ban size={13} />{b}</li>)}</ul>}
          {!single.blocked.length && single.warnings.length > 0 && <ul className="dd-warn">{single.warnings.map(w => <li key={w}><AlertTriangle size={13} />{w}</li>)}</ul>}
        </> : prep && <>
          <p>{bytes(prep.total.bytes)} · {prep.total.files.toLocaleString()} files in {prep.total.count} item{prep.total.count === 1 ? '' : 's'}{prep.merged > 0 && <span className="dim"> · {prep.merged} selected item{prep.merged === 1 ? ' is' : 's are'} inside another selected folder and go{prep.merged === 1 ? 'es' : ''} with it</span>}</p>
          {prep.blockedCount > 0 && <p className="dd-skip">{prep.blockedCount} can’t be deleted and will be left alone.</p>}
          <ul className="dd-items">{prep.items.map(i => <li key={i.path} className={i.blocked.length ? 'blocked' : ''}>
            <span className="mono" title={i.path}>{i.name}{dir(i.kind) ? '/' : ''}</span><span className="dd-size">{bytes(i.bytes)}</span>
            {i.blocked.length > 0 ? <span className="dd-why no"><Ban size={12} />{i.blocked[0]}</span> : i.warnings.length > 0 ? <span className="dd-why warn"><AlertTriangle size={12} />{i.warnings[0]}</span> : null}</li>)}</ul>
        </>}
    </div></DialogDescription>
    {prep && !partial && !allBlocked && <form onSubmit={submit} className="dd-form">
      <fieldset className="dd-modes" disabled={busy || !prep.id}>
        <label className={mode === 'trash' ? 'on' : ''}><input type="radio" name="mode" checked={mode === 'trash'} disabled={!prep.trash.available} onChange={() => { setMode('trash'); setError(''); }} />
          <span><strong>Move to trash</strong><small>{prep.trash.available ? <>Can be restored. Frees space only once it is emptied{prep.trashDays ? <>, which Homebase does after {prep.trashDays} days</> : null}.</> : (single?.trash?.error || prep.items.find(i => i.trash?.error)?.trash?.error || 'No trash on this filesystem.')}</small></span></label>
        <label className={mode === 'permanent' ? 'on danger' : ''}><input type="radio" name="mode" checked={mode === 'permanent'} onChange={() => { setMode('permanent'); setError(''); }} />
          <span><strong>Delete permanently</strong><small>Frees the space now. It cannot be undone.</small></span></label>
      </fieldset>
      {needsPw && <div className="dd-password"><label htmlFor="delete-password">Password for <span className="mono">{user || 'the server account'}</span></label>
        <input ref={pw} id="delete-password" type="password" autoComplete="current-password" autoFocus value={password} disabled={busy} onChange={e => { setPassword(e.target.value); setError(''); }} aria-invalid={!!error} />
        <p className="form-help">{mode === 'permanent' ? 'Required for every permanent delete.' : 'Required for over 1 GB or 1,000 files in total.'} Checked on the server, never stored.</p></div>}
      {error && <p className="form-help form-error" role="alert">{error}</p>}
      {!prep.id && !error && <p className="form-help form-error">This confirmation expired. Close and try again.</p>}
      <div className="dialog-actions"><button type="button" className="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className={`button ${mode === 'permanent' ? 'destructive' : 'primary'}`} disabled={busy || !prep.id || (needsPw && !password)}><Trash2 size={13} />{busy ? 'Working…' : `${mode === 'trash' ? 'Move to trash' : 'Delete permanently'}${prep.total.count > 1 ? ` (${prep.total.count})` : ''}`}</button></div>
    </form>}
    {(partial || allBlocked || (!prep && error)) && <>{!prep && error && <p className="form-help form-error">{error}</p>}<div className="dialog-actions"><button className="button" onClick={close} autoFocus>Close</button></div></>}
  </DialogContent></Dialog>;
}

/* ---------- UsageDetail ---------- */
type Item = {
  path: string; name: string; kind: string; size: number; apparent: number; files: number; newest: number | null; oldest: number | null;
  partial: boolean; error: string | null; hardlink: boolean; shareOfUsed: number | null; fstype: string; growth?: number | null; isNew?: boolean;
  category: {id: string; label: string; verdict: Verdict; hint: string} | null; gone?: boolean; statError?: string | null; changed?: boolean;
  stat?: {mtime: number; ctime: number; atime: number; birthtime: number | null; atimeQuality: 'exact' | 'approximate' | 'none'; user: string; group: string; mode: string; nlink: number; mine: boolean};
  reclaim?: {bytes: number; uncertain: boolean; notes: string[]}; openBy?: {items: {pid: number; name: string; files: number; deleted: number; cwd: boolean}[]; more: number; hidden: number};
  packages?: string[]; git?: {root: string; branch: string | null; lastActivity: number | null; worktree: boolean} | null;
  canDelete?: {ok: boolean; reason?: string}; extensions?: {top: {ext: string; bytes: number; files: number}[]; small: number; complete: boolean} | null;
};
const when = (t: number | null | undefined, now: number) => t ? <span title={new Date(t).toLocaleString()}>{since(now - t)} <span className="dim">· {new Date(t).toLocaleDateString()}</span></span> : '—';
const pct = (v: number) => v >= 0.1 ? `${(v * 100).toFixed(0)}%` : v >= 0.001 ? `${(v * 100).toFixed(1)}%` : '<0.1%';

export default function UsageDetail({mount, path, parentSize, now, scannedAt, onOpen, onClose, token, user, onDeleted}: {
  mount: string; path: string; parentSize: number | null; now: number; scannedAt?: number; onOpen?: () => void; onClose?: () => void; token?: string; user?: string; onDeleted?: (r: DeleteResult) => void;
}) {
  const [state, setState] = useState<{key: string; item?: Item; error?: string} | null>(null), [deleting, setDeleting] = useState(false), key = `${mount}:${path}:${scannedAt}`;
  useEffect(() => {
    const ctl = new AbortController(), t = setTimeout(() => {
      fetch(`/api/storage/item?mount=${encodeURIComponent(mount)}&path=${encodeURIComponent(path)}`, {signal: ctl.signal})
        .then(async r => { const v = await r.json(); if (!r.ok) throw Error(v.error); return v as Item; })
        .then(item => setState({key, item}), e => { if (!ctl.signal.aborted) setState({key, error: (e as Error).message}); });
    }, 140);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [mount, path, key]);
  const fresh = state?.key === key, it = state?.item, error = fresh ? state?.error : undefined;
  const head = <div className="ud-head"><div><small className="dim">{onClose ? 'Selected' : 'This folder'}</small><strong className="mono" title={path}>{(fresh && it?.name) || path.split('/').pop() || mount}</strong></div>
    <div className="ud-head-actions">{onOpen && <button className="button small" onClick={onOpen}>Open<ArrowRight size={12} /></button>}{onClose && <button className="icon-button" aria-label="Clear selection" onClick={onClose}><X size={14} /></button>}</div></div>;
  if (error) return <aside className="usage-detail">{head}<p className="dim">{error}</p></aside>;
  if (!it) return <aside className="usage-detail" aria-busy="true">{head}<p className="dim">Loading details…</p></aside>;
  const dir = it.kind === 'dir' || it.kind === 'locked' || it.kind === 'mount', st = it.stat, cat = it.category, open = it.openBy;
  const warnings = [it.gone && 'It no longer exists. It was deleted or moved after the scan.', it.changed && 'It changed type since the scan. Rescan before acting on it.',
    it.statError && `Could not be read now (${it.statError}).`, it.error && it.kind === 'locked' && (it.error === 'TIMEOUT' ? 'The scan ran out of time here.' : 'The scan could not read inside it, so its size is incomplete.'),
    it.partial && it.kind === 'dir' && 'Some folders inside could not be read, so the size is incomplete.', it.kind === 'mount' && 'Another filesystem is mounted here. Its space is not counted in this scan; pick it above to scan it.'].filter(Boolean) as string[];
  const rows: [string, React.ReactNode, string?][] = [
    ['On disk', <>{bytes(it.size)}{parentSize ? <span className="dim"> · {pct(it.size / parentSize)} of this folder</span> : null}</>],
    ...(it.apparent > it.size * 1.1 + 4096 ? [['Apparent size', `${bytes(it.apparent)} (sparse or compressed)`, 'What programs see as the length; the disk holds less'] as [string, string, string]] : []),
    ...(it.shareOfUsed != null ? [['Of used space', pct(it.shareOfUsed)] as [string, string]] : []),
    ...(dir ? [['Files', it.files.toLocaleString()] as [string, string]] : []),
    ...(it.isNew ? [['Since the previous scan', 'New'] as [string, string]] : it.growth != null ? [['Since the previous scan', Math.abs(it.growth) < 1024 ** 2 ? 'About the same' : `${it.growth > 0 ? '+' : '−'}${bytes(Math.abs(it.growth))}`] as [string, string]] : []),
    ...(it.reclaim ? [['Deleting frees', <>{it.reclaim.uncertain ? '≈ up to ' : ''}{bytes(it.reclaim.bytes)}</>] as [string, React.ReactNode]] : []),
    ...(dir ? [['Newest change inside', when(it.newest, now), 'Most recent modification of any file below. A folder’s own date only changes when entries are added or removed.'], ['Oldest file inside', it.oldest ? when(it.oldest, now) : <span className="dim">Rescan to see</span>]] as [string, React.ReactNode, string?][]
      : [['Modified', when(st?.mtime ?? it.newest, now), 'Last change to the content']] as [string, React.ReactNode, string?][]),
    ...(st ? [...(dir ? [['Folder entries changed', when(st.mtime, now), 'Last time something was added, removed or renamed directly in this folder']] as [string, React.ReactNode, string?][] : []),
      ['Metadata changed', when(st.ctime, now), 'ctime: permissions, owner, renames or content. Not the creation time.'],
      ...(st.birthtime ? [['Created', when(st.birthtime, now)] as [string, React.ReactNode]] : []),
      ...(st.atimeQuality !== 'none' ? [['Last read', <>{when(st.atime, now)}{st.atimeQuality === 'approximate' && <span className="dim"> · approximate</span>}</>, st.atimeQuality === 'approximate' ? 'This filesystem uses relatime: reads update this at most once a day, and only when it is older than the last change' : undefined]] as [string, React.ReactNode, string?][] : []),
      ['Owner', <span className="mono">{st.user}:{st.group}</span>], ['Permissions', <span className="mono">{st.mode}{st.nlink > 1 && !dir ? ` · ${st.nlink} links` : ''}</span>]] as [string, React.ReactNode, string?][] : []),
  ];
  return <aside className={`usage-detail${fresh ? '' : ' stale'}`} aria-busy={!fresh}>
    {head}{warnings.map(w => <div key={w} className="gpu-note drive-warn"><AlertTriangle size={13} />{w}</div>)}
    {cat ? <div className="ud-cat" style={{borderColor: VERDICTS[cat.verdict][1]}}><span className="ud-verdict" style={{color: VERDICTS[cat.verdict][1]}}>{VERDICTS[cat.verdict][0]}</span><strong>{cat.label}</strong><p>{cat.hint}</p></div>
      : !it.gone && <div className="ud-cat none"><span className="ud-verdict dim">Uncategorised</span><p className="dim">Not a known cache, log or system location. Judge by the dates and owner below.</p></div>}
    <dl className="detail-list compact ud-list">{rows.map(([k, v, t]) => <div key={k} title={t}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    {!!it.reclaim?.notes.length && <ul className="ud-notes">{it.reclaim.notes.map(n => <li key={n}>{n}</li>)}</ul>}
    {it.canDelete && <p className={`ud-perm ${it.canDelete.ok ? '' : 'no'}`}>{it.canDelete.ok ? 'You can delete this as the dashboard user.' : `You can’t delete this as the dashboard user: ${it.canDelete.reason}.`}</p>}
    {fresh && onClose && token && it.canDelete?.ok && !it.gone && it.kind !== 'mount' && cat?.verdict !== 'keep' && <button className="button small danger-outline ud-delete" onClick={() => setDeleting(true)}><Trash2 size={12} />Delete…</button>}
    {deleting && token && <DeleteDialog mount={mount} paths={[path]} token={token} user={user} now={now} onClose={() => setDeleting(false)} onDone={r => { setDeleting(false); announceDelete(r, it.name); onDeleted?.(r); }} />}
    {open && (open.items.length > 0 || open.hidden > 0) && (() => {
      const total = open.items.length + open.more;
      const names = [...new Set(open.items.map(p => p.name))];
      const top = names.slice(0, 3);
      return <div className="ud-section"><h5><Cpu size={12} />In use</h5>
        {open.items.length ? <>
          <p className="ud-small">Used by {total} {total === 1 ? 'program' : 'programs'} right now{top.length ? <> (<span className="mono">{top.join(', ')}</span>{names.length > 3 || open.more > 0 ? ', …' : ''})</> : null}.</p>
          <details className="details-box compact">
            <summary>Show programs and process IDs</summary>
            <ul className="ud-procs">{open.items.map(p => <li key={p.pid}><span className="mono">{p.name}</span><span className="dim">PID {p.pid} · {[p.files && `${p.files} open file${p.files > 1 ? 's' : ''}${p.deleted ? ` (${p.deleted} already deleted)` : ''}`, p.cwd && 'working directory'].filter(Boolean).join(' · ')}</span></li>)}{open.more > 0 && <li className="dim">and {open.more} more</li>}</ul>
          </details>
        </> : <p className="dim">None of your processes use it.</p>}
        {open.hidden > 0 && <p className="dim ud-small">{open.hidden} processes of other users (root, services) can’t be checked without root.</p>}</div>;
    })()}
    {!!it.packages?.length && <div className="ud-section"><h5><Package size={12} />Installed by {it.packages.length === 1 ? 'package' : `${it.packages.length} packages`}</h5>
      <p className="mono ud-small">{it.packages.slice(0, 8).join(', ')}{it.packages.length > 8 ? ` and ${it.packages.length - 8} more` : ''}</p>
      <p className="dim ud-small">Remove it with <span className="mono">sudo apt remove</span>, not by deleting files.</p></div>}
    {it.git && <div className="ud-section"><h5><GitBranch size={12} />Git repository</h5>
      <p className="ud-small"><span className="mono">{it.git.branch || 'no branch'}</span>{it.git.lastActivity ? <span className="dim"> · last git activity {ago(now - it.git.lastActivity)}</span> : null}</p>
      {it.git.root !== it.path && <p className="dim ud-small mono" title={it.git.root}>in {it.git.root}</p>}
      <p className="dim ud-small">Check for uncommitted or unpushed work (<span className="mono">git status</span>, <span className="mono">git log @{'{u}'}..</span>) before deleting.</p></div>}
    {it.extensions && (it.extensions.top.length > 0 || it.extensions.small > 0) && <div className="ud-section"><h5>What it holds</h5>
      <ul className="ud-ext">{it.extensions.top.map(e => <li key={e.ext}><span className="mono">{e.ext}</span><span className="meter small"><span style={{width: `${Math.max(2, e.bytes / it.size * 100)}%`}} /></span><span>{bytes(e.bytes)}</span></li>)}
        {it.extensions.small > 0 && <li><span className="dim">files under 1 MB</span><span className="meter small"><span style={{width: `${Math.max(2, it.extensions.small / it.size * 100)}%`, background: '#6b6e76'}} /></span><span>{bytes(it.extensions.small)}</span></li>}</ul></div>}
  </aside>;
}
