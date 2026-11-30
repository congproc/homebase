// Worker thread for parallel subtree scanning in usage-scan.mjs.
import {parentPort} from 'node:worker_threads';
import {readdirSync, lstatSync} from 'node:fs';

parentPort.on('message', ({id, dirPath, dev, mountpoints, deadline, smallFile}) => {
  const mntSet = new Set(mountpoints);
  const seen = new Set();
  const stats = {files: 0, dirs: 0, bytes: 0, errors: 0, vanished: 0, path: dirPath};
  let rootSt;
  try {
    rootSt = lstatSync(dirPath);
  } catch (e) {
    parentPort.postMessage({id, node: {k: 'locked', d: 0, s: 0, f: 0, m: 0, e: e.code || 'EIO', p: 1}, stats: {...stats, errors: 1, partial: false}, hasHardlinks: false});
    return;
  }
  const root = {k: 'dir', d: Number(rootSt.blocks) * 512, s: Number(rootSt.size), f: 0, m: Math.trunc(rootSt.mtimeMs), ch: []};
  const stack = [[root, dirPath]];
  let partial = false, hasHardlinks = false, lastProgress = Date.now();

  while (stack.length) {
    if (Date.now() > deadline) { partial = true; break; }
    const [node, curPath] = stack.pop();
    let names;
    try {
      names = readdirSync(curPath);
    } catch (e) {
      node.k = 'locked'; node.e = e.code || 'EIO'; stats.errors++; continue;
    }
    stats.dirs++; stats.path = curPath;
    const prefix = curPath === '/' ? '/' : curPath + '/';
    const small = {n: '', k: 'files', d: 0, s: 0, f: 0, m: 0, o: 0, x: 0};
    let hlSmall = null;

    for (let i = 0; i < names.length; i++) {
      if ((i & 31) === 0 && Date.now() > deadline) { node.p = 1; node.e = 'TIMEOUT'; partial = true; break; }
      const name = names[i], full = prefix + name;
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
        if (Number(st.dev) !== dev || mntSet.has(full)) { node.ch.push({n: name, k: 'mount', d: 0, s: 0, f: 0, m: mtime}); continue; }
        const child = {n: name, k: 'dir', d: Number(st.blocks) * 512, s: Number(st.size), f: 0, m: mtime, ch: []};
        node.ch.push(child); stack.push([child, full]); continue;
      }
      stats.files++;
      let d = Number(st.blocks) * 512;
      const s = Number(st.size), linked = st.nlink > 1;
      let hlKey = null;
      if (linked) {
        const key = `${st.dev}:${st.ino}`;
        if (seen.has(key)) d = 0;
        else { seen.add(key); hlKey = key; hasHardlinks = true; }
      }
      stats.bytes += d;
      const k = st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other';
      if (k === 'file' && d >= smallFile) {
        node.ch.push({n: name, k, d, s, f: 1, m: mtime, ...(linked && !d ? {h: 1} : {}), ...(hlKey ? {_hl: hlKey} : {})});
      } else if (linked && !d && s >= smallFile) {
        node.ch.push({n: name, k, d: 0, s, f: 1, m: mtime, h: 1});
      } else {
        small.d += d; small.s += s; small.f++; small.x++;
        if (mtime > small.m) small.m = mtime;
        if (!small.o || mtime < small.o) small.o = mtime;
        if (hlKey) (hlSmall ??= []).push([hlKey, d]);
      }
    }
    if (small.x) {
      if (hlSmall) small._hl = hlSmall;
      node.ch.push(small);
    }
    const now = Date.now();
    if (now - lastProgress > 400) {
      lastProgress = now;
      parentPort.postMessage({type: 'progress', id, stats: {...stats}});
    }
  }
  if (partial) for (const [n] of stack) { n.p = 1; n.k = 'locked'; n.e = 'TIMEOUT'; }
  parentPort.postMessage({id, flat: flatten(root), stats: {...stats, partial}, hasHardlinks});
});

// Structured clone recurses, so a deeply nested tree can overflow the stack. Send breadth-first
// records [parentIndex, nodeWithoutChildren, hasChildren]; usage-scan.mjs rebuilds them in order.
function flatten(root) {
  const out = [], queue = [[root, -1]];
  for (let i = 0; i < queue.length; i++) {
    const [node, parent] = queue[i], {ch, ...rest} = node;
    out.push([parent, rest, !!ch]);
    if (ch) for (const c of ch) queue.push([c, i]);
  }
  return out;
}
