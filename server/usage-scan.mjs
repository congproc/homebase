import {lstat, mkdir, readFile, rename} from 'node:fs/promises';
import {opendirSync, lstatSync, createWriteStream} from 'node:fs';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGunzip, createGzip} from 'node:zlib';
import {dirname, join} from 'node:path';

export const SMALL_FILE = 1048576;
const CONCURRENCY = 4, STAT_BATCH = 32;
export const scannerNodeFlags = (expectedFiles = 0) => ['--max-semi-space-size=4', `--max-old-space-size=${Math.min(4096, Math.max(512, Math.ceil(expectedFiles / 1e6 * 320 / 64) * 64))}`];

export async function scanTree(root, {mountpoints = new Set(), onProgress, deadline = Infinity, smallFile = SMALL_FILE} = {}) {
  const top = await lstat(root);
  if (!top.isDirectory()) throw Error(`${root} is not a directory`);
  const dev = top.dev, seen = new Set(), stats = {files: 0, dirs: 0, bytes: 0, errors: 0, vanished: 0, path: root};
  const tree = {n: root, k: 'dir', d: Number(top.blocks) * 512, s: Number(top.size), f: 0, m: Math.trunc(top.mtimeMs), ch: []};
  const queue = [[tree, root]], waiting = [];
  let partial = false, last = 0, active = 0, completed = 0;
  const notify = () => { while (waiting.length) waiting.pop()(); };

  async function readDir(node, dirPath) {
    const names = [];
    try {
      const dir = opendirSync(dirPath, {bufferSize: 256});
      try { let ent; while ((ent = dir.readSync()) !== null) names.push(ent.name); } finally { dir.closeSync(); }
    } catch (e) { node.k = 'locked'; node.e = e.code || 'EIO'; stats.errors++; return; }
    stats.dirs++; stats.path = dirPath;
    const small = {n: '', k: 'files', d: 0, s: 0, f: 0, m: 0, o: 0, x: 0};
    for (let i = 0; i < names.length; i += STAT_BATCH) {
      if (Date.now() > deadline) { node.p = 1; node.e = 'TIMEOUT'; partial = true; break; }
      for (let j = i; j < Math.min(i + STAT_BATCH, names.length); j++) {
        const name = names[j], full = join(dirPath, name);
        let st, err;
        try { st = lstatSync(full); if (!st.isDirectory() && st.nlink > 1) st = lstatSync(full, {bigint: true}); } catch (e) { err = e; st = null; }
        if (!st) { if (err?.code === 'ENOENT') stats.vanished++; else { node.ch.push({n: name, k: 'other', d: 0, s: 0, f: 0, m: 0, e: err?.code || 'EIO'}); stats.errors++; } continue; }
        const mtime = Math.trunc(Number(st.mtimeMs));
        if (st.isDirectory()) {
          if (Number(st.dev) !== dev || mountpoints.has(full)) { node.ch.push({n: name, k: 'mount', d: 0, s: 0, f: 0, m: mtime}); continue; }
          const child = {n: name, k: 'dir', d: Number(st.blocks) * 512, s: Number(st.size), f: 0, m: mtime, ch: []};
          node.ch.push(child); queue.push([child, full]); notify(); continue;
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
  }

  await Promise.all(Array.from({length: CONCURRENCY}, async () => {
    for (;;) {
      if (Date.now() > deadline) { partial = true; return; }
      const job = queue.pop();
      if (!job) { if (active === 0) return; await new Promise(r => waiting.push(r)); continue; }
      active++; try { await readDir(...job); } finally { active--; notify(); }
      if (++completed % 32 === 0) await new Promise(setImmediate);
      if (onProgress && Date.now() - last > 500) { last = Date.now(); onProgress({...stats}); }
    }
  }));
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

function* jsonChunks(value) {
  const stack = [], ancestors = new Set(), prep = (v, k) => v && typeof v.toJSON === 'function' ? v.toJSON(k) : v;
  let chunk = '', key = '', parentArray = false;
  value = prep(value, key);
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') throw new TypeError('Cache payload is not JSON');
  for (;;) {
    if (value && typeof value === 'object') {
      if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
      const array = Array.isArray(value), keys = array ? null : Object.keys(value);
      if (!array && keys.every(k => value[k] === null || typeof value[k] !== 'object')) chunk += JSON.stringify(value);
      else { ancestors.add(value); stack.push({value, keys, index: 0, first: true, array}); chunk += array ? '[' : '{'; }
    } else chunk += JSON.stringify(value) ?? (parentArray ? 'null' : '');
    let next = false;
    while (stack.length) {
      const f = stack.at(-1);
      if (f.index === (f.array ? f.value.length : f.keys.length)) { chunk += f.array ? ']' : '}'; ancestors.delete(f.value); stack.pop(); continue; }
      key = f.array ? String(f.index++) : f.keys[f.index++]; value = prep(f.value[key], key);
      if (!f.array && (value === undefined || typeof value === 'function' || typeof value === 'symbol')) continue;
      if (!f.first) chunk += ','; f.first = false;
      if (!f.array) chunk += JSON.stringify(key) + ':';
      parentArray = f.array; next = true; break;
    }
    if (chunk.length >= 65536) { yield chunk; chunk = ''; }
    if (!next) break;
  }
  if (chunk) yield chunk;
}

export async function writeCache(out, payload) {
  await mkdir(dirname(out), {recursive: true, mode: 0o700});
  await pipeline(Readable.from(jsonChunks(payload), {objectMode: false}), createGzip(), createWriteStream(out + '.tmp', {mode: 0o600}));
  await rename(out + '.tmp', out);
}
export const readCache = out => readFile(out).then(async b => {
  let json = ''; const unzip = createGunzip(); unzip.setEncoding('utf8');
  await pipeline(Readable.from([b]), unzip, async src => { for await (const c of src) json += c; });
  return JSON.parse(json);
}, () => null);
