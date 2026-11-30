// Child-process disk usage scanner entry point.
import {readFile, rename, statfs, writeFile} from 'node:fs/promises';
import {scanTree, annotateGrowth, writeCache, readCache} from './usage-scan.mjs';
import {findCandidates, growthHotspots} from './candidates.mjs';
import {parseSwaps} from './categories.mjs';

export const summaryPath = cache => cache.replace(/\.json\.gz$/, '') + '.meta.json';
export async function writeSummary(cache, summary) {
  const file = summaryPath(cache);
  await writeFile(file + '.tmp', JSON.stringify(summary), {mode: 0o600});
  await rename(file + '.tmp', file);
}
export const summarize = (meta, tree, root, swaps) =>
  ({version: 1, meta, candidates: findCandidates(tree, root, {swaps}), hotspots: meta.previous && tree.g != null ? growthHotspots(tree, root) : null});

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [root, out, mountsJson] = process.argv.slice(2), started = Date.now(), send = m => { if (process.send) process.send(m); };
  try {
    const {tree, stats} = await scanTree(root, {mountpoints: new Set(JSON.parse(mountsJson || '[]')), onProgress: p => send({type: 'progress', ...p}), deadline: started + 3600000, parallel: true});
    send({type: 'progress', ...stats, phase: 'saving'});
    let previous = await readCache(out);
    const prevMeta = previous?.meta?.root === root ? {scannedAt: previous.meta.scannedAt, bytes: previous.tree?.d ?? previous.meta.bytes} : null;
    if (prevMeta && previous.tree) annotateGrowth(tree, previous.tree);
    previous = null;
    const fs = await statfs(root).catch(() => null);
    const meta = {root, scannedAt: Date.now(), durationMs: Date.now() - started, files: stats.files, dirs: stats.dirs, bytes: tree.d, errors: stats.errors, vanished: stats.vanished,
      partial: stats.partial || !!tree.p, stoppedEarly: !!stats.partial, fsUsed: fs ? (fs.blocks - fs.bfree) * fs.bsize : null, previous: prevMeta};
    const swaps = parseSwaps(await readFile('/proc/swaps', 'utf8').catch(() => ''));
    await writeCache(out, {version: 1, meta, tree});
    await writeSummary(out, summarize(meta, tree, root, swaps));
    send({type: 'done', meta}); process.exit(0);
  } catch (e) { send({type: 'error', error: e.message}); process.exit(1); }
}
