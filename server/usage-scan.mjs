import {lstat, mkdir, readFile, rename} from 'node:fs/promises';
import {readdirSync, lstatSync, createWriteStream} from 'node:fs';
import os from 'node:os';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {Worker} from 'node:worker_threads';
import {createGunzip, createGzip} from 'node:zlib';
import {dirname} from 'node:path';

export const SMALL_FILE = 1048576;
const CONCURRENCY = 4, STAT_BATCH = 32;
const WORKER_URL = new URL('./usage-scan-worker.mjs', import.meta.url);
export const scannerNodeFlags = (expectedFiles = 0) => ['--max-semi-space-size=4', `--max-old-space-size=${Math.min(4096, Math.max(512, Math.ceil(expectedFiles / 1e6 * 320 / 64) * 64))}`];

function scanDirSync(node, dirPath, {dev, mountpoints, seen, stats, queue, deadline, smallFile}) {
  let names;
  try {
    names = readdirSync(dirPath);
  } catch (e) { node.k = 'locked'; node.e = e.code || 'EIO'; stats.errors++; return false; }
  stats.dirs++; stats.path = dirPath;
  const prefix = dirPath === '/' ? '/' : dirPath + '/';
  const small = {n: '', k: 'files', d: 0, s: 0, f: 0, m: 0, o: 0, x: 0};
  let partial = false;
  for (let i = 0; i < names.length; i += STAT_BATCH) {
    if (Date.now() > deadline) { node.p = 1; node.e = 'TIMEOUT'; partial = true; break; }
    const end = Math.min(i + STAT_BATCH, names.length);
    for (let j = i; j < end; j++) {
      const name = names[j], full = prefix + name;
      let st, err = null;
      try {
        st = lstatSync(full, {throwIfNoEntry: false});
        if (st && !st.isDirectory() && st.nlink > 1) st = lstatSync(full, {bigint: true});
      } catch (e) { err = e; st = null; }
      if (!st) {
        if (!err || err.code === 'ENOENT') stats.vanished++;
        else { node.ch.push({n: name, k: 'other', d: 0, s: 0, f: 0, m: 0, e: err.code || 'EIO'}); stats.errors++; }
        continue;
      }
      const mtime = Math.trunc(Number(st.mtimeMs));
      if (st.isDirectory()) {
        if (Number(st.dev) !== dev || mountpoints.has(full)) { node.ch.push({n: name, k: 'mount', d: 0, s: 0, f: 0, m: mtime}); continue; }
        const child = {n: name, k: 'dir', d: Number(st.blocks) * 512, s: Number(st.size), f: 0, m: mtime, ch: []};
        node.ch.push(child); queue.push([child, full]); continue;
      }
      stats.files++;
      let d = Number(st.blocks) * 512; const s = Number(st.size), linked = st.nlink > 1;
      if (linked) { const key = `${st.dev}:${st.ino}`; if (seen.has(key)) d = 0; else seen.add(key); }
      stats.bytes += d;
      const k = st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other';
      if (k === 'file' && d >= smallFile) node.ch.push({n: name, k, d, s, f: 1, m: mtime, ...(linked && !d ? {h: 1} : {})});
      else if (linked && !d && s >= smallFile) node.ch.push({n: name, k, d: 0, s, f: 1, m: mtime, h: 1});
      else { small.d += d; small.s += s; small.f++; small.x++; if (mtime > small.m) small.m = mtime; if (!small.o || mtime < small.o) small.o = mtime; }
    }
  }
  if (small.x) node.ch.push(small);
  return partial;
}

function unflatten(flat) {
  const nodes = new Array(flat.length);
  for (let i = 0; i < flat.length; i++) {
    const [parent, node, hasCh] = flat[i];
    if (hasCh) node.ch = [];
    nodes[i] = node;
    if (parent >= 0) nodes[parent].ch.push(node);
  }
  return nodes[0];
}

function resolveCrossHardlinks(root, seen, stats) {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (n._hl) {
      if (typeof n._hl === 'string') {
        if (seen.has(n._hl)) { stats.bytes -= n.d; n.d = 0; n.h = 1; } else seen.add(n._hl);
      } else if (n.k === 'files') {
        for (const [key, d] of n._hl) { if (seen.has(key)) { n.d -= d; stats.bytes -= d; } else seen.add(key); }
      }
      delete n._hl;
    }
    if (n.ch) for (let i = n.ch.length - 1; i >= 0; i--) stack.push(n.ch[i]);
  }
}

export async function scanTree(rootArg, {mountpoints = new Set(), onProgress, deadline = Infinity, smallFile = SMALL_FILE, parallel = false} = {}) {
  // Child paths are built as `dir + '/' + name`, so a trailing slash would double up and miss mountpoint matches.
  const root = rootArg.length > 1 ? rootArg.replace(/\/+$/, '') || '/' : rootArg;
  const top = await lstat(root);
  if (!top.isDirectory()) throw Error(`${root} is not a directory`);
  const dev = top.dev, seen = new Set(), stats = {files: 0, dirs: 0, bytes: 0, errors: 0, vanished: 0, path: root};
  const tree = {n: rootArg, k: 'dir', d: Number(top.blocks) * 512, s: Number(top.size), f: 0, m: Math.trunc(top.mtimeMs), ch: []};
  const queue = [[tree, root]];
  let partial = false, last = 0;

  if (parallel && (os.availableParallelism?.() ?? 1) > 1) {
    let seedDirs = 0;
    while (queue.length && queue.length < CONCURRENCY * 4 && seedDirs < 64) {
      if (Date.now() > deadline) { partial = true; break; }
      const [node, dirPath] = queue.shift();
      seedDirs++;
      if (scanDirSync(node, dirPath, {dev, mountpoints, seen, stats, queue, deadline, smallFile})) partial = true;
    }
    if (queue.length && !partial) {
      const nWorkers = Math.min(CONCURRENCY, Math.max(2, Math.floor((os.availableParallelism?.() ?? 2) / 2)), queue.length);
      const mntArr = [...mountpoints];
      const jobs = new Map();
      const workers = Array.from({length: nWorkers}, () => new Worker(WORKER_URL));
      const workerProg = new Map();
      let hardlinks = false;
      try {
        await new Promise((resolve, reject) => {
          let active = 0, settled = false;
          const finish = err => { if (settled) return; settled = true; if (err) reject(err); else resolve(); };
          const emitProgress = () => {
            if (!onProgress || Date.now() - last <= 500) return;
            last = Date.now();
            const tot = {...stats};
            for (const s of workerProg.values()) { tot.files += s.files; tot.dirs += s.dirs; tot.bytes += s.bytes; tot.errors += s.errors; tot.vanished += s.vanished; tot.path = s.path; }
            onProgress(tot);
          };
          const dispatch = w => {
            if (settled) return;
            if (Date.now() > deadline) { partial = true; if (active === 0) finish(); return; }
            const next = queue.pop();
            if (!next) { if (active === 0) finish(); return; }
            const [node, dirPath] = next;
            const id = Math.random();
            active++;
            jobs.set(id, {node, worker: w});
            w.postMessage({id, dirPath, dev, mountpoints: mntArr, deadline, smallFile});
          };
          for (const w of workers) {
            w.on('message', msg => {
              if (msg.type === 'progress') { workerProg.set(msg.id, msg.stats); emitProgress(); return; }
              const j = jobs.get(msg.id);
              jobs.delete(msg.id);
              workerProg.delete(msg.id);
              active--;
              if (j) {
                const {node} = j, sub = unflatten(msg.flat);
                node.k = sub.k; node.d = sub.d; node.s = sub.s; node.m = sub.m;
                if (sub.e) node.e = sub.e;
                if (sub.p) node.p = 1;
                if (sub.ch) node.ch = sub.ch;
                stats.files += msg.stats.files; stats.dirs += msg.stats.dirs;
                stats.bytes += msg.stats.bytes; stats.errors += msg.stats.errors;
                stats.vanished += msg.stats.vanished; stats.path = msg.stats.path;
                if (msg.stats.partial) partial = true;
                if (msg.hasHardlinks) hardlinks = true;
                emitProgress();
              }
              dispatch(w);
            });
            w.on('error', finish);
            dispatch(w);
          }
        });
      } finally {
        await Promise.all(workers.map(w => w.terminate().catch(() => {})));
      }
      // Resolve hardlinks shared across worker subtrees once, in tree order, so ownership doesn't depend on which worker finished first.
      if (hardlinks) resolveCrossHardlinks(tree, seen, stats);
      if (partial) for (const [node] of queue) { node.p = 1; node.k = 'locked'; node.e = 'TIMEOUT'; }
      return {tree: aggregate(tree), stats: {...stats, partial}};
    }
  }

  let completed = 0;
  while (queue.length) {
    if (Date.now() > deadline) { partial = true; break; }
    const [node, dirPath] = queue.pop();
    if (scanDirSync(node, dirPath, {dev, mountpoints, seen, stats, queue, deadline, smallFile})) partial = true;
    if (++completed % 32 === 0) await new Promise(setImmediate);
    if (onProgress && Date.now() - last > 500) { last = Date.now(); onProgress({...stats}); }
  }
  if (partial) for (const [node] of queue) { node.p = 1; node.k = 'locked'; node.e = 'TIMEOUT'; }
  return {tree: aggregate(tree), stats: {...stats, partial}};
}

export function aggregate(root) {
  const order = [], stack = [root];
  while (stack.length) { const n = stack.pop(); order.push(n); for (const c of n.ch || []) if (c.ch) stack.push(c); }
  for (let i = order.length - 1; i >= 0; i--) {
    const n = order[i]; let d = n.d, s = n.s, f = 0, m = 0, o = 0, p = n.p || (n.e ? 1 : 0);
    for (const c of n.ch) {
      d += c.d; s += c.s; f += c.f; if (c.m > m) m = c.m; if (c.p || c.e) p = 1;
      const co = c.ch || c.k === 'files' ? c.o : c.f ? c.m : 0; if (co && (!o || co < o)) o = co;
    }
    n.d = d; n.s = s; n.f = f; n.m = m || n.m; if (o) n.o = o; if (p) n.p = 1;
    n.ch.sort((a, b) => b.d - a.d || b.s - a.s);
    if (!n.ch.length) delete n.ch;
  }
  return root;
}

export function annotateGrowth(tree, prev) {
  if (!prev) return tree;
  const stack = [[tree, prev]];
  while (stack.length) {
    const [n, p] = stack.pop(); n.g = n.d - p.d; if (!n.ch) continue;
    const before = new Map((p.ch || []).map(c => [c.k === 'files' ? '\0files' : c.n, c]));
    for (const c of n.ch) { const q = before.get(c.k === 'files' ? '\0files' : c.n); if (q) stack.push([c, q]); else if (c.d) { c.g = c.d; c.nw = 1; } }
  }
  return tree;
}

const SIMPLE_KEY = /^[A-Za-z0-9_$-]+$/;
function* jsonChunks(value) {
  const stack = [];
  let chunk = '', key = '', parentArray = false;
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') throw new TypeError('Cache payload is not JSON');
  for (;;) {
    if (value && typeof value === 'object') {
      const array = Array.isArray(value), keys = array ? null : Object.keys(value);
      if (!array && keys.every(k => value[k] === null || typeof value[k] !== 'object')) chunk += JSON.stringify(value);
      else { stack.push({value, keys, index: 0, first: true, array}); chunk += array ? '[' : '{'; }
    } else chunk += JSON.stringify(value) ?? (parentArray ? 'null' : '');
    let next = false;
    while (stack.length) {
      const f = stack.at(-1);
      if (f.index === (f.array ? f.value.length : f.keys.length)) { chunk += f.array ? ']' : '}'; stack.pop(); continue; }
      key = f.array ? String(f.index++) : f.keys[f.index++]; value = f.value[key];
      if (!f.array && (value === undefined || typeof value === 'function' || typeof value === 'symbol')) continue;
      if (!f.first) chunk += ','; f.first = false;
      if (!f.array) chunk += (SIMPLE_KEY.test(key) ? `"${key}":` : JSON.stringify(key) + ':');
      parentArray = f.array; next = true; break;
    }
    if (chunk.length >= 65536) { yield chunk; chunk = ''; }
    if (!next) break;
  }
  if (chunk) yield chunk;
}

export async function writeCache(out, payload) {
  await mkdir(dirname(out), {recursive: true, mode: 0o700});
  await pipeline(Readable.from(jsonChunks(payload), {objectMode: false}), createGzip({level: 1}), createWriteStream(out + '.tmp', {mode: 0o600}));
  await rename(out + '.tmp', out);
}
export const readCache = out => readFile(out).then(async b => {
  const chunks = [], unzip = createGunzip();
  await pipeline(Readable.from([b]), unzip, async src => { for await (const c of src) chunks.push(c); });
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}, () => null);
