import {spawn} from 'node:child_process';
import {accessSync, constants} from 'node:fs';
import {readFile, rm, statfs} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {CATEGORIES, categorize, parseSwaps} from './categories.mjs';
import {describe} from './usage-item.mjs';
import {openPaths, usedOn} from './cleanup.mjs';
import {growthHotspots} from './candidates.mjs';
import {readCache, scannerNodeFlags, writeCache} from './usage-scan.mjs';
import {summarize, summaryPath, writeSummary} from './usage-scan-run.mjs';
import {BIG, checkTarget, createTrashLog, exceedsLimits, fingerprint, moveToTrash, newId, protectedPaths, sameFile, trashFor} from './delete.mjs';
export {growthHotspots};

const SCANNER = fileURLToPath(new URL('./usage-scan-run.mjs', import.meta.url));
const CACHE_DIR = path.join(os.homedir(), '.local/state/homebase/storage');
const KEEP_IN_MEMORY = 180000, PENDING_MS = 300000, MAX_BATCH = 200;
const REAL_FS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'bcachefs', 'jfs', 'reiserfs', 'vfat', 'exfat', 'ntfs', 'ntfs3', 'fuseblk', 'nfs', 'nfs4', 'cifs', 'smb3']);
export const LIMITS = {top: 200, nested: 40, depth: 3};

const unescape = s => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
export const parseMountinfo = raw => raw.split('\n').filter(Boolean).map(line => {
  const [l, r = ''] = line.split(' - '), f = l.split(' '), rf = r.split(' ');
  return {device: f[2], root: unescape(f[3] || ''), mount: unescape(f[4] || ''), opts: f[5] || '', fstype: rf[0], source: unescape(rf[1] || '')};
}).filter(m => m.mount.startsWith('/'));

const within = (root, base) => base === '/' || root === base || root.startsWith(base + '/');
export function scanTargets(entries) {
  const cands = entries.filter(m => REAL_FS.has(m.fstype) && !m.mount.startsWith('/snap/') && !m.mount.startsWith('/var/lib/docker/')), kept = [];
  for (const m of [...cands].sort((a, b) => a.root.length - b.root.length)) if (!kept.some(k => k.device === m.device && within(m.root, k.root))) kept.push(m);
  return cands.filter(m => kept.includes(m));
}
export function segments(rel) {
  if (typeof rel !== 'string' || rel.length > 4096 || rel.includes('\0')) throw Error('Invalid path');
  const parts = rel.split('/').filter(Boolean);
  if (parts.some(p => p === '.' || p === '..')) throw Error('Invalid path');
  return parts;
}
export function view(node, depth = 2, {top = LIMITS.top, nested = LIMITS.nested, at = null, swaps} = {}, level = 0) {
  const {ch: _ch, ...out} = node;
  if (at && node.n !== '') { const t = categorize(at, swaps); if (t) out.t = t; }
  if (!node.ch) return out;
  out.c = node.ch.length;
  if (depth <= 0) return out;
  const limit = level === 0 ? top : nested, kept = node.ch.slice(0, limit), rest = node.ch.slice(limit);
  out.ch = kept.map(c => view(c, depth - 1, {top, nested, swaps, at: at && c.n ? path.posix.join(at, c.n) : null}, level + 1));
  if (rest.length) out.ch.push(rest.reduce((a, c) => ({...a, d: a.d + c.d, s: a.s + c.s, f: a.f + c.f, m: Math.max(a.m, c.m), x: a.x + 1}), {n: '', k: 'more', d: 0, s: 0, f: 0, m: 0, x: 0}));
  return out;
}
export function find(tree, parts) { let n = tree; for (const p of parts) { n = n.ch?.find(c => c.n === p); if (!n) return null; } return n; }

const cacheFile = mount => path.join(CACHE_DIR, createHash('sha256').update(mount).digest('hex').slice(0, 16) + '.json.gz');
const hasBin = bin => (process.env.PATH || '').split(path.delimiter).some(d => {
  if (!d) return false;
  try { accessSync(path.join(d, bin), constants.X_OK); return true; } catch { return false; }
});
const PRIORITY = [...(hasBin('ionice') ? ['ionice', '-c3'] : []), ...(hasBin('nice') ? ['nice', '-n', '19'] : [])];

export function createUsage({mountinfo = () => readFile('/proc/self/mountinfo', 'utf8'), swapsFile = '/proc/swaps', proc = '/proc', cacheOf = cacheFile, record = () => {},
  protect = protectedPaths(), trashLog, trashDays = 7, verifyPassword = async () => { throw Error('Password check unavailable'); }, home = os.homedir(), dpkg} = {}) {
  const swaps = async () => parseSwaps(await readFile(swapsFile, 'utf8').catch(() => ''));
  const jobs = new Map(), trees = new Map(), failures = new Map(), generation = new Map(), summaries = new Map(), pending = new Map();
  const gen = m => generation.get(m) || 0;
  const mounts = async () => { const all = parseMountinfo(await mountinfo()); return {all, targets: scanTargets(all)}; };
  const target = async mount => { const t = (await mounts()).targets.find(m => m.mount === mount); if (!t) throw Error('Unknown filesystem'); return t; };

  async function summaryOf(mount) {
    if (summaries.has(mount)) return summaries.get(mount);
    const g = gen(mount);
    let s = await readFile(summaryPath(cacheOf(mount)), 'utf8').then(JSON.parse, () => null);
    if (!s) { const data = await readCache(cacheOf(mount)); if (data?.tree) { s = summarize(data.meta, data.tree, data.meta?.root ?? mount, await swaps()); await writeSummary(cacheOf(mount), s).catch(() => {}); } }
    if (g === gen(mount)) summaries.set(mount, s);
    return s;
  }
  const metaOf = async m => (await summaryOf(m))?.meta ?? null;

  async function load(mount) {
    const hit = trees.get(mount); if (hit) { hit.at = Date.now(); return hit; }
    for (;;) {
      const g = gen(mount), data = await readCache(cacheOf(mount));
      if (g !== gen(mount)) continue;
      if (!data) return null;
      const entry = {meta: data.meta, tree: data.tree, at: Date.now()}; trees.set(mount, entry); return entry;
    }
  }
  setInterval(() => { for (const [k, v] of trees) if (Date.now() - v.at > KEEP_IN_MEMORY) trees.delete(k); }, 60000).unref();

  async function list() {
    const {targets} = await mounts();
    return {mounts: await Promise.all(targets.map(async m => {
      const fs = await statfs(m.mount).catch(() => null), job = jobs.get(m.mount);
      return {mount: m.mount, fstype: m.fstype, source: m.source, ...(fs ? {total: fs.blocks * fs.bsize, used: (fs.blocks - fs.bfree) * fs.bsize, available: fs.bavail * fs.bsize} : {}),
        scan: await metaOf(m.mount), running: job ? {startedAt: job.startedAt, progress: job.progress} : null, lastError: job ? null : failures.get(m.mount) || null};
    }))};
  }

  async function start(mount, {unlimited = false} = {}) {
    const {all, targets} = await mounts();
    if (!targets.find(m => m.mount === mount)) throw Error('Unknown filesystem');
    if (jobs.has(mount)) throw Error('A scan of this filesystem is already running');
    const [cmd, ...pre] = [...PRIORITY, process.execPath], flags = unlimited ? ['--max-semi-space-size=4'] : scannerNodeFlags((await metaOf(mount))?.files ?? 0);
    const child = spawn(cmd, [...pre, ...flags, SCANNER, mount, cacheOf(mount), JSON.stringify(all.map(m => m.mount).filter(m => m !== mount))], {stdio: ['ignore', 'ignore', 'pipe', 'ipc']});
    const job = {child, startedAt: Date.now(), progress: {files: 0, dirs: 0, bytes: 0, errors: 0, path: mount}};
    let stderr = '', outcome = null;
    child.stderr.on('data', b => { stderr = (stderr + b).slice(-2000); });
    child.on('message', msg => { if (msg?.type === 'progress') job.progress = {files: msg.files, dirs: msg.dirs, bytes: msg.bytes, errors: msg.errors, path: msg.path}; else if (msg?.type === 'done' || msg?.type === 'error') outcome = msg; });
    child.on('exit', (code, signal) => {
      jobs.delete(mount); clearTimeout(job.watchdog);
      if (outcome?.type === 'done') { generation.set(mount, gen(mount) + 1); trees.delete(mount); summaries.delete(mount); failures.delete(mount); record(`Storage scan finished: ${mount}`); }
      else if (!job.cancelled && !unlimited && !outcome && (signal === 'SIGABRT' || code === 134) && /heap limit|out of memory/i.test(stderr)) { record(`Storage scan of ${mount} needed more memory; retrying without a limit`); start(mount, {unlimited: true}).catch(e => failures.set(mount, e.message)); }
      else if (!job.cancelled) failures.set(mount, outcome?.error || stderr.trim().split('\n').pop() || `Scanner stopped (${signal || code})`);
    });
    child.on('error', e => { clearTimeout(job.watchdog); jobs.delete(mount); failures.set(mount, e.message); });
    job.watchdog = setTimeout(() => { outcome = {type: 'error', error: 'The scan took too long and was stopped'}; child.kill('SIGKILL'); }, 65 * 60000);
    job.watchdog.unref(); jobs.set(mount, job); failures.delete(mount); record(`Storage scan started: ${mount}`); return {started: true};
  }
  const cancel = mount => { const job = jobs.get(mount); if (!job) throw Error('No scan is running for this filesystem'); job.cancelled = true; job.child.kill('SIGTERM'); return {cancelled: true}; };

  async function locate(mount, rel) {
    const t = await target(mount), parts = segments(rel), entry = await load(mount);
    if (!entry) return {target: t, entry: null, parts};
    const node = find(entry.tree, parts); if (!node) throw Error('Not found in the last scan');
    return {target: t, entry, parts, node, full: path.posix.join(mount, ...parts)};
  }
  async function tree(mount, rel = '/', depth = 2) {
    const {entry, parts, node, full} = await locate(mount, rel);
    return entry ? {mount, path: '/' + parts.join('/'), meta: entry.meta, node: view(node, Math.min(LIMITS.depth, Math.max(1, Number(depth) || 2)), {at: full, swaps: await swaps()}), categories: CATEGORIES} : {mount, meta: null, node: null};
  }
  async function item(mount, rel = '/') {
    const {target: t, entry, node, full} = await locate(mount, rel); if (!entry) throw Error('Not scanned yet');
    const fs = await statfs(mount).catch(() => null);
    return describe({mount: t, full, node, swaps: await swaps(), fsUsed: fs ? (fs.blocks - fs.bfree) * fs.bsize : null, proc});
  }
  async function growth(mount) { await target(mount); const s = await summaryOf(mount); return s?.meta?.previous && s.hotspots ? {since: s.meta.previous.scannedAt, total: s.meta.bytes - s.meta.previous.bytes, items: s.hotspots} : null; }
  async function candidates(mount, {checkOpen = true} = {}) {
    await target(mount); const s = await summaryOf(mount); if (!s) return {items: [], groups: [], more: 0, scanned: false};
    const open = checkOpen ? await openPaths(proc) : [];
    return {...s.candidates, items: s.candidates.items.map(i => ({...i, inUse: open.some(o => o === i.path || o.startsWith(i.path + '/'))})), scanned: true, scannedAt: s.meta.scannedAt};
  }

  trashLog ??= createTrashLog({home});
  async function forget(mount, parts) {
    const entry = await load(mount); if (!entry || !parts.length) return;
    const chain = [entry.tree];
    for (const p of parts.slice(0, -1)) { const n = chain.at(-1).ch?.find(c => c.n === p); if (!n) return; chain.push(n); }
    const parent = chain.at(-1), i = parent.ch?.findIndex(c => c.n === parts.at(-1)) ?? -1; if (i < 0) return;
    const [gone] = parent.ch.splice(i, 1);
    for (const n of chain) { n.d -= gone.d; n.s -= gone.s; n.f -= gone.f; if (n.g != null) n.g -= gone.d; }
    entry.meta = {...entry.meta, adjusted: true};
    const full = path.posix.join(mount, ...parts), under = p => p === full || p.startsWith(full + '/'), holds = p => full.startsWith(p + '/'), s = await summaryOf(mount);
    if (s) {
      for (const it of s.candidates.items) { const g = s.candidates.groups.find(x => x.category === it.category); if (under(it.path)) { if (g) { g.bytes -= it.bytes; g.count--; } } else if (holds(it.path)) { it.bytes -= gone.d; if (g) g.bytes -= gone.d; } }
      s.candidates.items = s.candidates.items.filter(it => !under(it.path)); s.candidates.groups = s.candidates.groups.filter(g => g.count > 0);
      if (s.hotspots) s.hotspots = s.hotspots.filter(h => !under(h.path)).map(h => holds(h.path) ? {...h, growth: h.growth - gone.d, bytes: h.bytes - gone.d} : h);
      s.meta = {...entry.meta, bytes: entry.tree.d};
    }
    if (!jobs.has(mount)) { await writeCache(cacheOf(mount), {version: 1, meta: entry.meta, tree: entry.tree}).catch(() => {}); if (s) await writeSummary(cacheOf(mount), s).catch(() => {}); }
  }

  const context = async () => ({all: (await mounts()).all.map(m => m.mount), swaps: await swaps()});
  const sweep = () => { for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k); };
  const describeOne = ({parts, node, full, check, trash}) => ({path: full, name: parts.at(-1) || full, kind: node.k, bytes: node.d, files: node.f, newest: node.m || null, blocked: check.blocked, warnings: check.warnings, partial: !!node.p, trash: trash ? (trash.error ? {available: false, error: trash.error} : {available: true, location: trash.dir}) : null});
  async function inspect(mount, rel, ctx) {
    const {target: t, entry, parts, node, full} = await locate(mount, rel); if (!entry) throw Error('Not scanned yet');
    const check = await checkTarget({full, mountRoot: mount, mountpoints: ctx.all, swaps: ctx.swaps, protect, home, proc, ...(dpkg ? {dpkg} : {})});
    const ok = !!check.st && !check.blocked.length, trash = ok ? await trashFor(check.st, mount, {home, create: false}) : null;
    return {target: t, parts, node, full, check, ok, trash, big: node.d >= BIG.bytes || node.f >= BIG.files || (ok ? await exceedsLimits(full).catch(() => true) : false)};
  }
  async function act(mount, it, mode, ctx) {
    const check = await checkTarget({full: it.full, mountRoot: mount, mountpoints: ctx.all, swaps: ctx.swaps, protect, home, proc, ...(dpkg ? {dpkg} : {})});
    if (check.blocked.length) throw Error(check.blocked[0]);
    if (!sameFile(fingerprint(check.st), it.fp)) throw Error('It changed since you opened it. Rescan or open it again.');
    let result = {};
    if (mode === 'trash') {
      const t = await trashFor(check.st, mount, {home}); if (t.error) throw Error(t.error);
      const moved = await moveToTrash(it.full, t);
      await trashLog.add({id: newId(), original: it.full, dir: t.dir, name: moved.name, dev: moved.dev, ino: moved.ino, at: Date.now(), bytes: it.bytes, files: it.files, mount});
      record(`Moved to trash: ${it.full}`); result = {trash: t.dir, name: moved.name};
    } else { await rm(it.full, {recursive: true, force: false}); record(`Deleted: ${it.full}`); }
    await forget(mount, it.parts); return result;
  }
  async function authorize(mode, big, password) {
    if (mode !== 'trash' && mode !== 'permanent') throw Error('Unsupported delete mode');
    if (mode === 'permanent' || big) { if (!password) throw Error('Password required: this is a permanent delete or over 1 GB / 1,000 files'); await verifyPassword(password); }
  }
  async function prepareDelete(mount, rel) {
    const i = await inspect(mount, rel, await context()); sweep(); const id = i.ok ? newId() : null;
    if (id) pending.set(id, {mount, items: [{parts: i.parts, full: i.full, fp: fingerprint(i.check.st), bytes: i.node.d, files: i.node.f, big: i.big}], big: i.big, at: Date.now()});
    return {id, ...describeOne(i), needsPassword: {trash: i.big, permanent: true}, trashDays};
  }
  async function remove(id, mode, password) {
    const p = typeof id === 'string' && pending.get(id);
    if (mode !== 'trash' && mode !== 'permanent') throw Error('Unsupported delete mode');
    if (!p || p.items.length !== 1 || Date.now() - p.at > PENDING_MS) throw Error('This confirmation expired. Open the item and try again.');
    const [it] = p.items; await authorize(mode, p.big || await exceedsLimits(it.full).catch(() => true), password); pending.delete(id);
    const before = mode === 'permanent' ? await usedOn(p.mount) : null, result = await act(p.mount, it, mode, await context()), after = mode === 'permanent' ? await usedOn(p.mount) : null;
    return {mode, ...result, ...(mode === 'permanent' ? {freed: before != null && after != null ? Math.max(0, before - after) : null} : {})};
  }
  async function prepareMany(mount, rels) {
    if (!Array.isArray(rels) || !rels.length || rels.length > MAX_BATCH) throw Error(`Select between 1 and ${MAX_BATCH} items`);
    const paths = [...new Set(rels.map(r => '/' + segments(r).join('/')))], kept = paths.filter(p => !paths.some(q => q !== p && (q === '/' || p.startsWith(q + '/'))));
    const ctx = await context(), checked = []; for (const r of kept) checked.push(await inspect(mount, r, ctx));
    const ok = checked.filter(i => i.ok), bytes = ok.reduce((a, i) => a + i.node.d, 0), files = ok.reduce((a, i) => a + i.node.f, 0);
    const big = bytes >= BIG.bytes || files >= BIG.files || ok.some(i => i.big); sweep(); const id = ok.length ? newId() : null;
    if (id) pending.set(id, {mount, items: ok.map(i => ({parts: i.parts, full: i.full, fp: fingerprint(i.check.st), bytes: i.node.d, files: i.node.f, big: i.big})), big, at: Date.now()});
    return {id, items: checked.map(describeOne), merged: paths.length - kept.length, total: {bytes, files, count: ok.length}, blockedCount: checked.length - ok.length, trash: {available: ok.length > 0 && ok.every(i => i.trash && !i.trash.error)}, needsPassword: {trash: big, permanent: true}, trashDays};
  }
  async function removeMany(id, mode, password) {
    const p = typeof id === 'string' && pending.get(id);
    if (mode !== 'trash' && mode !== 'permanent') throw Error('Unsupported delete mode');
    if (!p || Date.now() - p.at > PENDING_MS) throw Error('This confirmation expired. Select the items and try again.');
    let big = p.big; for (const it of p.items) { if (big) break; big = await exceedsLimits(it.full).catch(() => true); }
    if (!big) big = p.items.reduce((a, it) => a + it.bytes, 0) >= BIG.bytes;
    await authorize(mode, big, password); pending.delete(id);
    const ctx = await context(), before = mode === 'permanent' ? await usedOn(p.mount) : null, results = [];
    for (const it of p.items) { try { await act(p.mount, it, mode, ctx); results.push({path: it.full, ok: true, bytes: it.bytes}); } catch (e) { results.push({path: it.full, ok: false, error: e.message}); } }
    const after = mode === 'permanent' ? await usedOn(p.mount) : null;
    return {mode, results, done: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, ...(mode === 'permanent' ? {freed: before != null && after != null ? Math.max(0, before - after) : null} : {})};
  }
  const trash = {
    list: async () => ({items: await trashLog.list(), days: trashDays}),
    restore: async id => { const e = await trashLog.restore(id); record(`Restored from trash: ${e.original}`); return {restored: e.original}; },
    purge: async (id, password) => {
      await verifyPassword(password); const e = (await trashLog.list()).find(x => x.id === id), before = e ? await usedOn(e.mount) : null;
      const [gone] = await trashLog.purge({id}), after = e ? await usedOn(e.mount) : null;
      record(`Emptied from trash: ${gone.original}`); return {freed: before != null && after != null ? Math.max(0, before - after) : null};
    },
  };
  if (trashDays > 0) setInterval(() => { trashLog.purge({days: trashDays}).then(g => { for (const e of g) record(`Trash auto-emptied: ${e.original}`); }, () => {}); }, 3600000).unref();
  return {list, targets: async () => (await mounts()).targets, scanMeta: async m => (await target(m), await metaOf(m)), start, cancel, tree, item, candidates, growth, prepareDelete, prepareMany, removeMany, remove, trash, stopAll: () => { for (const j of jobs.values()) j.child.kill('SIGTERM'); }};
}
