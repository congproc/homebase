import {mkdir, readFile, readdir, readlink, rename, stat, statfs, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DAY = 86400000, MB = 1048576, KEEP_DAYS = 120, FIT_DAYS = 30;
export const LEVELS = {warnPercent: 85, criticalPercent: 95, warnDays: 14, criticalDays: 3};
const dayKey = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export const addSample = (points = [], sample) => {
  const key = dayKey(sample.at);
  return [...points.filter(p => dayKey(p.at) !== key && sample.at - p.at < KEEP_DAYS * DAY), sample].sort((a, b) => a.at - b.at);
};
export function forecast(points, {available, now = Date.now()} = {}) {
  const recent = points.filter(p => now - p.at <= FIT_DAYS * DAY);
  if (recent.length < 4 || recent.at(-1).at - recent[0].at < 3 * DAY) return null;
  const xs = recent.map(p => (p.at - recent[0].at) / DAY), ys = recent.map(p => p.used);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0, den = 0;
  for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  const perDay = den ? num / den : 0;
  return {perDay, daysLeft: available != null && perDay >= 10 * MB ? available / perDay : null, days: Math.round(xs.at(-1)), points: recent.length};
}
export const levelOf = ({percent, daysLeft}) => percent >= LEVELS.criticalPercent || (daysLeft != null && daysLeft <= LEVELS.criticalDays) ? 'critical' : percent >= LEVELS.warnPercent || (daysLeft != null && daysLeft <= LEVELS.warnDays) ? 'warn' : 'ok';

let delCache = {at: 0, raw: null};
export function invalidateDeletedOpenCache() {
  delCache = {at: 0, raw: null};
}

async function scanDeletedOpen(proc) {
  const pids = (await readdir(proc).catch(() => [])).filter(p => /^\d+$/.test(p));
  const raw = []; let hidden = 0;
  for (let i = 0; i < pids.length; i += 32) {
    await Promise.all(pids.slice(i, i + 32).map(async pid => {
      const fdDir = path.join(proc, pid, 'fd');
      let fds; try { fds = await readdir(fdDir); } catch (e) { if (e.code === 'EACCES') hidden++; return; }
      if (!fds.length) return;
      const links = await Promise.all(fds.map(fd => readlink(path.join(fdDir, fd)).catch(() => null)));
      const hits = [];
      for (let j = 0; j < fds.length; j++) {
        const l = links[j];
        if (l && l.endsWith(' (deleted)') && l.startsWith('/') && !l.startsWith('/memfd:')) hits.push([fds[j], l]);
      }
      if (!hits.length) return;
      const [commRaw, stats] = await Promise.all([
        readFile(path.join(proc, pid, 'comm'), 'utf8').catch(() => '?'),
        Promise.all(hits.map(([fd]) => stat(path.join(fdDir, fd)).catch(() => null))),
      ]);
      const comm = commRaw.trim() || '?';
      for (let j = 0; j < hits.length; j++) {
        const st = stats[j];
        if (!st?.isFile() || !(st.blocks * 512)) continue;
        raw.push({pid: Number(pid), name: comm, path: hits[j][1].slice(0, -10), bytes: st.blocks * 512, dev: st.dev, ino: st.ino});
      }
    }));
  }
  return {raw, hidden};
}

async function deletedOpenSnapshot(proc) {
  const useCache = proc === '/proc';
  const previous = delCache;
  if (useCache && previous.raw && Date.now() - previous.at < 2000) return previous.raw;
  const snap = await scanDeletedOpen(proc);
  if (useCache && delCache === previous) delCache = {at: Date.now(), raw: snap};
  return snap;
}

function deletedOpenResult(snap, devs) {
  const items = [];
  for (const r of snap.raw) {
    if (devs && !devs.has(r.dev)) continue;
    if (!items.some(i => i.pid === r.pid && i.ino === r.ino && i.dev === r.dev)) items.push(r);
  }
  const unique = new Map();
  for (const i of items) unique.set(`${i.dev}:${i.ino}`, Math.max(unique.get(`${i.dev}:${i.ino}`) || 0, i.bytes));
  items.sort((a, b) => b.bytes - a.bytes);
  return {items: items.slice(0, 30).map(({dev: _d, ino: _i, ...i}) => i), total: [...unique.values()].reduce((a, b) => a + b, 0), hidden: snap.hidden};
}

export async function deletedOpen({proc = '/proc', devs} = {}) {
  return deletedOpenResult(await deletedOpenSnapshot(proc), devs);
}

export function createSpace({targets, file = path.join(os.homedir(), '.local/state/homebase/storage/space-history.json'), every = 3600000, proc = '/proc'} = {}) {
  let history = null, timer = null; const current = new Map();
  const load = async () => history ??= await readFile(file, 'utf8').then(JSON.parse, () => ({}));
  async function sample(now = Date.now()) {
    await load(); const mounts = await targets();
    for (const m of mounts) {
      const fs = await statfs(m.mount).catch(() => null); if (!fs) continue;
      const total = fs.blocks * fs.bsize, used = (fs.blocks - fs.bfree) * fs.bsize, available = fs.bavail * fs.bsize, percent = used + available ? Math.round(used / (used + available) * 100) : 0;
      history[m.mount] = addSample(history[m.mount], {at: now, used, total});
      const fc = forecast(history[m.mount], {available, now});
      current.set(m.mount, {mount: m.mount, used, total, available, percent, forecast: fc, level: levelOf({percent, daysLeft: fc?.daysLeft ?? null}), at: now});
    }
    for (const k of current.keys()) if (!mounts.some(m => m.mount === k)) current.delete(k);
    await mkdir(path.dirname(file), {recursive: true, mode: 0o700}).then(() => writeFile(file + '.tmp', JSON.stringify(history), {mode: 0o600})).then(() => rename(file + '.tmp', file)).catch(() => {});
    return [...current.values()];
  }
  return {
    sample, status: () => [...current.values()],
    start() { if (!timer) { sample().catch(() => {}); timer = setInterval(() => sample().catch(() => {}), every); timer.unref(); } },
    async history(mount) { await load(); return history[mount] || []; },
    async deletedOpen(mount) {
      const [snap, st] = await Promise.all([deletedOpenSnapshot(proc), stat(mount).catch(() => null)]);
      return deletedOpenResult(snap, st ? new Set([st.dev]) : undefined);
    },
  };
}
