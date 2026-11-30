import {readdir, readFile, writeFile, rename, mkdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import os from 'node:os';
import {readLog, SITES, LOG_DIR, describeAgent} from './traffic.mjs';

const DIR = os.homedir() + '/.local/state/homebase', FILE = DIR + '/alerts.json', GROUP_MS = 600e3, MAX_ALERTS = 300, MAX_KNOWN = 2000;
let state = null, running = null, saving = Promise.resolve();
const done = new Map(), label = r => { const a = describeAgent(r.ua); return `${a.device} · ${a.browser}`; };

async function load() {
  if (state) return state;
  let text = null; try { text = await readFile(FILE, 'utf8'); state = JSON.parse(text); } catch { state = null; }
  if (!state || !Array.isArray(state.alerts)) {
    if (text !== null) { await rename(FILE, `${FILE}.corrupt-${Date.now()}`).catch(() => {}); console.error('alerts: state file was unreadable; saved a copy and started fresh'); }
    state = {seeded: false, lastAt: 0, knownAgents: [], alerts: []};
  }
  return state;
}
function save() {
  const job = saving.then(async () => {
    await mkdir(DIR, {recursive: true, mode: 0o700});
    const tmp = `${FILE}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    await writeFile(tmp, JSON.stringify(state) + '\n', {mode: 0o600}); await rename(tmp, FILE);
  });
  saving = job.catch(() => {}); return job;
}

async function scan() {
  const s = await load(), seeding = !s.seeded, known = new Set(s.knownAgents), names = await readdir(LOG_DIR).catch(() => []);
  const sinceDay = s.lastAt ? new Date(s.lastAt - 86400e3).toISOString().slice(0, 10) : '';
  let changed = false, maxAt = s.lastAt, fresh = 0;
  for (const site of SITES) {
    const re = new RegExp(`^${site.prefix}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`);
    for (const name of names.filter(n => (n.match(re)?.[1] || '') >= sinceDay && re.test(n)).sort()) {
      const p = `${LOG_DIR}/${name}`, records = await readLog(p);
      let i = done.has(p) && done.get(p) <= records.length ? done.get(p) : records.findIndex(r => r.at > s.lastAt);
      if (i < 0) i = records.length;
      for (; i < records.length; i++) {
        const r = records[i]; maxAt = Math.max(maxAt, r.at);
        if (r.m !== 'POST' && !r.sid) continue;
        if (r.m === 'POST' && r.p === '/login' && (r.s === 401 || r.s === 429)) {
          if (seeding) continue;
          const open = s.alerts.find(a => a.kind === 'failed-login' && a.site === site.id && a.ip === r.ip && r.at - a.lastAt < GROUP_MS);
          if (open) { open.count++; open.lastAt = r.at; open.read = false; if (r.s === 429) open.rateLimited = true; open.severity = open.count >= 5 || open.rateLimited ? 'high' : 'medium'; }
          else { s.alerts.push({id: randomBytes(6).toString('hex'), kind: 'failed-login', site: site.id, siteName: site.name, ip: r.ip, source: r.src, device: label(r), count: 1, rateLimited: r.s === 429, severity: r.s === 429 ? 'high' : 'medium', at: r.at, lastAt: r.at, read: false}); fresh++; }
          changed = true;
        } else if (r.sid && r.src === 'funnel' && r.ua && !known.has(r.ua)) {
          known.add(r.ua); changed = true;
          if (!seeding && r.m === 'POST' && r.p === '/login' && r.s === 303) { s.alerts.push({id: randomBytes(6).toString('hex'), kind: 'new-device', site: site.id, siteName: site.name, ip: r.ip, source: r.src, device: label(r), ua: r.ua.slice(0, 300), sid: r.sid, count: 1, severity: 'medium', at: r.at, lastAt: r.at, read: false}); fresh++; }
        }
      }
      done.set(p, records.length);
    }
  }
  if (seeding) { s.seeded = true; changed = true; }
  if (maxAt !== s.lastAt) { s.lastAt = maxAt; changed = true; }
  if (changed) { s.knownAgents = [...known].slice(-MAX_KNOWN); s.alerts = s.alerts.slice(-MAX_ALERTS); await save(); }
  return fresh;
}

export const checkAlerts = () => (running ||= scan().catch(e => { console.error('alerts:', e.message); return 0; }).finally(() => { running = null; }));
export async function getAlerts() { const s = await load(); return {alerts: [...s.alerts].sort((a, b) => b.lastAt - a.lastAt), unread: s.alerts.filter(a => !a.read).length, learning: !s.seeded}; }
export async function unreadAlerts() { return (await load()).alerts.filter(a => !a.read).length; }
export async function updateAlerts({action, id}) {
  const s = await load();
  if (action === 'read-all') s.alerts.forEach(a => { a.read = true; });
  else if (action === 'read' || action === 'dismiss') {
    const a = s.alerts.find(x => x.id === id); if (!a) throw new Error('Alert not found');
    if (action === 'read') a.read = true; else s.alerts = s.alerts.filter(x => x !== a);
  } else if (action === 'clear-read') s.alerts = s.alerts.filter(a => !a.read);
  else throw new Error('Unsupported action');
  await save(); return getAlerts();
}
