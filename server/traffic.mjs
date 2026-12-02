import {open, readdir, stat, readFile, writeFile, rename, mkdir} from 'node:fs/promises';
import {StringDecoder} from 'node:string_decoder';
import {isIP} from 'node:net';
import {execFile} from 'node:child_process';
import path from 'node:path';
import {config} from './config.mjs';

export const LOG_DIR = config.traffic.logDir, SITES = config.traffic.sites;
const CONTROL_FILE = config.traffic.controlFile, SESSION_DAYS = 30, ONLINE_MS = 120e3, CACHE_IDLE = 600e3;
const RANGES = {'24h': {hours: 24, bucket: 3600e3}, '7d': {hours: 168, bucket: 21600e3}, '30d': {hours: 720, bucket: 86400e3}};
const POLL = new Set(['/status.json', '/data.json', '/service-worker.js']), PAGE = new Set(['/', '/index.html']);
const run = (bin, args) => new Promise(r => execFile(bin, args, {timeout: 8000, maxBuffer: 8388608}, (e, out) => r(e ? null : out)));

export async function readControl() {
  try { const c = JSON.parse(await readFile(CONTROL_FILE, 'utf8')); return {revoked: Array.isArray(c.revoked) ? c.revoked : [], blocked: Array.isArray(c.blocked) ? c.blocked : [], revokedBefore: typeof c.revokedBefore === 'string' ? c.revokedBefore : null}; }
  catch (e) { if (e.code === 'ENOENT') return {revoked: [], blocked: [], revokedBefore: null}; throw new Error('Access-control file is unreadable: ' + e.message); }
}
let writing = Promise.resolve();
export function updateControl({action, sid, sids, ip, label}) {
  const job = writing.then(async () => {
    const c = await readControl(), at = new Date().toISOString(); label = typeof label === 'string' ? label.slice(0, 120) : '';
    if (action === 'revoke' || action === 'restore') {
      const list = [...new Set(Array.isArray(sids) ? sids : [sid])];
      if (!list.length || list.length > 200 || !list.every(x => typeof x === 'string' && /^[0-9a-f]{12}$/.test(x))) throw new Error('Invalid session');
      const group = list.length > 1 ? list[0] : undefined;
      c.revoked = c.revoked.filter(x => !list.includes(x.sid));
      if (action === 'revoke') for (const x of list) c.revoked.push({sid: x, at, label, ...(group ? {group} : {})});
    } else if (action === 'block' || action === 'unblock') {
      if (!isIP(ip || '')) throw new Error('Invalid IP address');
      if (action === 'block' && new Set(['127.0.0.1', '::1', ...((await tailscaleState()).devices.find(d => d.self)?.ips || [])]).has(ip)) throw new Error('That address is this server; blocking it would lock out every local and tailnet request.');
      c.blocked = c.blocked.filter(x => x.ip !== ip);
      if (action === 'block') c.blocked.push({ip, at, label});
    } else if (action === 'revoke-all') c.revokedBefore = at;
    else if (action === 'undo-revoke-all') c.revokedBefore = null;
    else throw new Error('Unsupported action');
    const cutoff = Date.now() - (SESSION_DAYS + 1) * 86400e3;
    c.revoked = c.revoked.filter(x => !Date.parse(x.at) || Date.parse(x.at) > cutoff);
    if (c.revokedBefore && Date.parse(c.revokedBefore) < cutoff) c.revokedBefore = null;
    if (!c.revokedBefore) delete c.revokedBefore;
    await mkdir(path.dirname(CONTROL_FILE), {recursive: true, mode: 0o700});
    const tmp = CONTROL_FILE + '.tmp-' + process.pid;
    await writeFile(tmp, JSON.stringify(c, null, 1) + '\n', {mode: 0o600}); await rename(tmp, CONTROL_FILE);
    trafficCache.clear();
    return c;
  });
  writing = job.catch(() => {}); return job;
}

const files = new Map(); let lastSweep = 0;
function sweepLogCache(now = Date.now()) { if (now - lastSweep >= 60e3) { lastSweep = now; for (const [p, c] of files) if (now - c.used > CACHE_IDLE) files.delete(p); } }
setInterval(sweepLogCache, CACHE_IDLE).unref();

export async function readLog(p) {
  let st; try { st = await stat(p); } catch { files.delete(p); return []; }
  let c = files.get(p);
  if (!c || st.size < c.size || st.ino !== c.ino) c = {size: 0, ino: st.ino, rest: '', decoder: new StringDecoder('utf8'), records: []};
  if (st.size > c.size) {
    const fh = await open(p, 'r');
    try {
      const buf = Buffer.alloc(65536);
      while (c.size < st.size) {
        const {bytesRead} = await fh.read(buf, 0, Math.min(buf.length, st.size - c.size), c.size); if (!bytesRead) break;
        const lines = (c.rest + c.decoder.write(buf.subarray(0, bytesRead))).split('\n'); c.rest = lines.pop() || '';
        for (const l of lines) { try { const r = JSON.parse(l); r.at = Date.parse(r.t); if (Number.isFinite(r.at)) c.records.push(r); } catch {} }
        c.size += bytesRead;
      }
    } finally { await fh.close(); }
  }
  c.used = Date.now(); files.set(p, c); sweepLogCache(c.used); return c.records;
}

const uaCache = new Map();
export function describeAgent(ua = '') {
  if (!ua) return {device: 'Unknown', browser: 'Unknown', kind: 'other', bot: false};
  const hit = uaCache.get(ua);
  if (hit) return hit;
  const bot = /bot|crawl|spider|slurp|curl|wget|python|go-http|headless|preview|facebookexternalhit|zalo.*preview/i.test(ua);
  const device = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android phone' : 'Android tablet') : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : /curl/i.test(ua) ? 'Command line' : 'Unknown';
  const browser = /Zalo/i.test(ua) ? 'Zalo' : /FBAN|FBAV|Messenger/.test(ua) ? 'Facebook' : /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /curl/i.test(ua) ? 'curl' : ua.split(/[ /]/)[0].slice(0, 24);
  const val = {device, browser, kind: bot ? 'bot' : /iPhone|Android.*Mobile/.test(ua) ? 'phone' : /iPad|Android/.test(ua) ? 'tablet' : device === 'Unknown' ? 'other' : 'desktop', bot};
  if (uaCache.size >= 2048) uaCache.delete(uaCache.keys().next().value);
  uaCache.set(ua, val);
  return val;
}

export function serveRoutes(status) {
  const routes = [];
  for (const [host, cfg] of Object.entries(status.Web || {})) for (const [p, h] of Object.entries(cfg.Handlers || {})) {
    const homebaseSocket = h.Proxy === `unix:${config.tailscale.socket}`;
    const port = homebaseSocket ? null : Number((h.Proxy || '').match(/:(\d+)/)?.[1]) || null;
    const site = homebaseSocket ? 'homebase' : SITES.find(s => s.port === port)?.id || (port === 8787 ? 'homebase' : null);
    const proxy = homebaseSocket ? 'Homebase (private socket)' : h.Proxy || h.Path || h.Text || '';
    routes.push({url: `https://${host.replace(/:443$/, '')}${p}`, proxy, port, public: !!status.AllowFunnel?.[host], site});
  }
  return routes;
}

let tsCache = {at: 0, value: null};
export async function tailscaleState() {
  if (Date.now() - tsCache.at < 15000 && tsCache.value) return tsCache.value;
  const [status, serve] = await Promise.all([run('tailscale', ['status', '--json']), run('tailscale', ['serve', 'status', '--json'])]);
  let devices = [], routes = [], error = null;
  try {
    const s = JSON.parse(status);
    const map = n => ({name: (n.DNSName || '').split('.')[0] || n.HostName, dns: (n.DNSName || '').replace(/\.$/, ''), os: n.OS, ips: n.TailscaleIPs || [], online: !!n.Online, active: !!n.Active, lastSeen: n.LastSeen && !n.LastSeen.startsWith('0001') ? n.LastSeen : null, rx: n.RxBytes || 0, tx: n.TxBytes || 0, connection: n.CurAddr ? 'direct' : n.Relay ? `relay (${n.Relay})` : null, self: false});
    devices = [{...map(s.Self), self: true, online: true}, ...Object.values(s.Peer || {}).filter(n => n.HostName !== 'funnel-ingress-node').map(map)].sort((a, b) => Number(b.self) - Number(a.self) || Number(b.online) - Number(a.online) || Date.parse(b.lastSeen || 0) - Date.parse(a.lastSeen || 0));
  } catch { error = 'Tailscale is not running or not installed'; }
  try { routes = serveRoutes(JSON.parse(serve || '{}')); } catch {}
  return (tsCache = {at: Date.now(), value: {devices, routes, error}}).value;
}

const prefixCache = new Map();
const prefix = (ip = '') => {
  if (!ip.includes(':')) return ip;
  const hit = prefixCache.get(ip);
  if (hit) return hit;
  const [l, r = ''] = ip.split('::'), a = l ? l.split(':') : [], b = r ? r.split(':') : [];
  const val = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b].slice(0, 4).join(':') + '::/64';
  if (prefixCache.size >= 4096) prefixCache.delete(prefixCache.keys().next().value);
  prefixCache.set(ip, val);
  return val;
};

const trafficCache = new Map();
export async function getTraffic(siteId, rangeId = '24h') {
  if (!SITES.length) return {configured: false, sites: [], configPath: config.configPath};
  const site = SITES.find(s => s.id === siteId) || SITES[0], range = RANGES[rangeId] ? rangeId : '24h', {hours, bucket} = RANGES[range];
  const cacheKey = `${site.id}:${range}`, now = Date.now(), cached = trafficCache.get(cacheKey);
  if (cached && now - cached.at < 5000) return cached.value;
  const since = now - hours * 3600e3, names = await readdir(LOG_DIR).catch(() => []);
  const dated = re => names.map(n => [n, n.match(re)?.[1]]).filter(([, d]) => d), reFor = s => new RegExp(`^${s.prefix}-(\\d{4}-\\d{2}-\\d{2})\\.jsonl$`);
  const sinceDay = new Date(since - 86400e3).toISOString().slice(0, 10);
  const all = (await Promise.all(dated(reFor(site)).filter(([, d]) => d >= sinceDay).sort((a, b) => a[1].localeCompare(b[1])).map(([n]) => readLog(`${LOG_DIR}/${n}`)))).flat();
  const rows = all.filter(r => r.at >= since);
  const [ts, control] = await Promise.all([tailscaleState(), readControl().catch(e => ({revoked: [], blocked: [], revokedBefore: null, error: e.message}))]);
  const revoked = new Set(control.revoked.map(x => x.sid)), blockedIps = new Set(control.blocked.map(x => x.ip)), tsByIp = new Map(ts.devices.flatMap(d => d.ips.map(ip => [ip, d.name])));

  const parent = new Map(), find = k => { let r = k; while (parent.has(r) && parent.get(r) !== r) r = parent.get(r); parent.set(k, r); return r; };
  const bk = r => `b:${r.ua || ''}|${prefix(r.ip)}`;
  for (const r of rows) { find(bk(r)); if (r.sid) { const x = find(bk(r)), y = find('s:' + r.sid); if (x !== y) parent.set(y, x); } }

  const sd = new Date(since); sd.setMinutes(0, 0, 0); if (bucket >= 86400e3) sd.setHours(0); else sd.setHours(sd.getHours() - sd.getHours() % (bucket / 3600e3));
  const start = sd.getTime(), n = Math.ceil((now - start) / bucket);
  const series = Array.from({length: n}, (_, i) => ({at: start + i * bucket, requests: 0, pageViews: 0, visitors: new Set()}));
  const heat = Array.from({length: 7}, () => Array(24).fill(0)), devices = new Map();
  let bytes = 0, pageViews = 0, signIns = 0, failed = 0;
  for (const r of rows) {
    const agent = describeAgent(r.ua), page = PAGE.has(r.p) && r.m === 'GET' && r.s === 200, key = find(bk(r));
    bytes += r.b || 0;
    if (page) { pageViews++; const d = new Date(r.at); heat[(d.getDay() + 6) % 7][d.getHours()]++; }
    if (r.m === 'POST' && r.p === '/login') { if (r.s === 303) signIns++; else if (r.s === 401 || r.s === 429) failed++; }
    const b = series[Math.min(n - 1, Math.max(0, Math.floor((r.at - start) / bucket)))]; b.requests++; if (page) b.pageViews++; if (!agent.bot) b.visitors.add(key);
    const dv = devices.get(key) || (devices.set(key, {key, sessions: new Set(), currentSession: null, ...agent, ua: r.ua || '', name: null, ips: new Set(), source: r.src, firstAt: r.at, lastAt: r.at, pageViews: 0, requests: 0, bytes: 0, signIns: 0, lastHasSession: false, lastPath: '/'}), devices.get(key));
    if (r.sid) { dv.sessions.add(r.sid); dv.currentSession = r.sid; }
    if (r.m === 'POST' && r.p === '/login' && r.s === 303) dv.signIns++;
    dv.requests++; dv.bytes += r.b || 0; if (page) dv.pageViews++; dv.ips.delete(r.ip); dv.ips.add(r.ip);
    dv.lastAt = r.at; dv.source = r.src; dv.lastHasSession = !!r.sid; if (!POLL.has(r.p)) dv.lastPath = r.p; dv.name = tsByIp.get(r.ip) || dv.name;
  }
  const list = [...devices.values()].map(({lastHasSession, ...d}) => {
    const ips = [...d.ips].reverse(), sessions = [...d.sessions];
    return {...d, sessions, ips, status: d.currentSession && lastHasSession && !revoked.has(d.currentSession) ? 'signed-in' : sessions.length ? 'signed-out' : 'visitor', online: now - d.lastAt < ONLINE_MS, blocked: ips.some(ip => blockedIps.has(ip)), rotatingIp: ips.length > 1};
  }).sort((a, b) => b.lastAt - a.lastAt);
  const people = list.filter(d => !d.bot);
  const result = {
    site, range, sites: SITES.filter(s => s.id === site.id || dated(reFor(s)).length).map(({id, name}) => ({id, name})), since, loggingSince: all[0]?.at || null,
    totals: {devices: people.length, signedIn: people.filter(d => d.status === 'signed-in').length, onlineNow: people.filter(d => d.online).length, bots: list.length - people.length, pageViews, requests: rows.length, bytes, signIns, failedSignIns: failed},
    series: series.map(b => ({at: b.at, requests: b.requests, pageViews: b.pageViews, visitors: b.visitors.size})), bucketMs: bucket, heat, devices: list.slice(0, 300),
    recent: rows.filter(r => !POLL.has(r.p)).slice(-40).reverse().map(r => ({at: r.at, ip: r.ip, name: tsByIp.get(r.ip) || null, method: r.m, path: r.p, status: r.s, source: r.src, agent: (a => `${a.device} · ${a.browser}`)(describeAgent(r.ua))})),
    access: {routes: ts.routes, devices: ts.devices.map(({name, os, online, lastSeen, self, ips}) => ({name, os, online, lastSeen, self, ip: ips.find(i => !i.includes(':')) || ips[0]})), error: ts.error},
    ownIps: ['127.0.0.1', '::1', ...(ts.devices.find(d => d.self)?.ips || [])], control, configured: true,
  };
  trafficCache.set(cacheKey, {at: Date.now(), value: result});
  return result;
}
