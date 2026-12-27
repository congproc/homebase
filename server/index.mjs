import {requestAccess, socketUid} from './access.mjs';
import {createV1Router, errorEnvelope, V1_POST} from './api-v1.mjs';
import {createAudit} from './audit.mjs';
import {authorize} from './authz.mjs';
import {config, CONFIG_PATH, ROOT} from './config.mjs';
import {serializeConfigOperation} from './config-file.mjs';
import {corsHeaders, fleetConnectSrc, FLEET_READ_PATHS} from './cors.mjs';
import {createDiscovery} from './discovery.mjs';
import {createFleetOrigins} from './fleet-origins.mjs';
import {loadIdentity} from './identity.mjs';
import {buildPairingUrl} from './pair.mjs';
import {prepareServeSocket, listenServeSocket} from './serve-socket.mjs';
import {createSetup} from './setup.mjs';
import {createSettings} from './settings.mjs';
import {getPowerState, savePowerSettings} from './services.mjs';
import {retiredAction} from './service-manage.mjs';
import {getTraffic, updateControl} from './traffic.mjs';
import {checkAlerts, getAlerts, unreadAlerts, updateAlerts} from './alerts.mjs';
import {readGpus} from './gpu.mjs';
import {readDisks} from './disks.mjs';
import {getDesktop, desktopAction} from './desktop.mjs';
import {getEnergy, readEnergy, startEnergyLog} from './energy.mjs';
import {detectFeatures, resolveFeatures} from './features.mjs';
import {VERSION, applyUpdate, checkForUpdate, startUpdateChecks, updateAvailable, updateStatus} from './update.mjs';
import {tmuxNew, tmuxKill, serviceAction, startAgent, stopAgent, SESSION_NAME} from './actions.mjs';
import {LAUNCHABLE, agentSnapshot, locateTools, AGENTS, agentBinary} from './agents.mjs';
import {createAiLimits} from './ai-limits.mjs';
import {getPowerProfile, savePowerProfile, startPowerProfiles} from './powerprofile.mjs';
import {getAdvice} from './advisor.mjs';
import {getMachine, machineAction, verifyOwnPassword} from './machine.mjs';
import {createUsage} from './usage.mjs';
import {createCleanup} from './cleanup.mjs';
import {protectedPaths} from './delete.mjs';
import {createSpace} from './space.mjs';
import http from 'node:http';
import os from 'node:os';
import {lstatSync, unlinkSync} from 'node:fs';
import {readFile, stat, statfs} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve, extname} from 'node:path';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {gzipSync} from 'node:zlib';

const exec = promisify(execFile), token = randomBytes(32).toString('hex'), TOOLS = ['docker', 'tmux'];
const run = async (bin, args = []) => { try { return {ok: true, output: (await exec(bin, args, {timeout: 6000, maxBuffer: 2 * 1024 * 1024})).stdout.trim()}; } catch (e) { return {ok: false, output: '', error: e.code === 'ENOENT' ? 'Not installed' : e.stderr?.trim() || e.message}; } };
const HOSTNAME = os.hostname(), USERNAME = os.userInfo().username, PLATFORM = `${os.type()} ${os.release()}`, TOTAL_MEM = os.totalmem();
const identity = await loadIdentity({displayName: config.displayName}).catch(error => {
  console.error(`Homebase: host identity unavailable: ${String(error?.message ?? error).replace(/[\r\n]+/g, ' ')}`);
  return null;
});
const audit = createAudit({hostId: identity?.hostId ?? null});
const featureConfig = {sites: config.traffic.sites.length, plugHost: config.energy.tapo?.host};
let previous = os.cpus(), history = [], snapshot, collecting = null, sleepCache = {at: 0, asleep: -1, periods: []}, lastViewed = 0, ollamaCheck = {at: 0, online: false};
let eventsRev = 0;
const events = [], record = message => { events.unshift({message, at: Date.now()}); events.splice(30); eventsRev++; };
record('Local monitoring started');

async function sleepPeriods(asleep) {
  const now = Date.now();
  if (sleepCache.at > 0 && Math.abs(asleep - sleepCache.asleep) < 2 && now - sleepCache.at < 300000) return sleepCache.periods;
  if (now - sleepCache.at < 60000) return sleepCache.periods;
  const r = await run('journalctl', ['-b', '-k', '--no-pager', '-o', 'short-unix', '--grep', 'PM: suspend (entry|exit)']);
  const periods = []; let open = null;
  for (const line of r.output.split('\n')) {
    const t = Number(line.split(' ')[0]) * 1000;
    if (!t) continue;
    if (line.includes('suspend entry')) open = t; else if (line.includes('suspend exit') && open) { periods.push({from: open, to: t}); open = null; }
  }
  return (sleepCache = {at: Date.now(), asleep, periods}).periods;
}

const usage = createUsage({record, trashDays: config.storage.trashDays, verifyPassword: verifyOwnPassword, protect: protectedPaths({root: ROOT})});
const cleanup = createCleanup({record});
const space = createSpace({targets: () => usage.targets()}); space.start();
const aiLimits = createAiLimits({config: config.aiLimits, installedAgents: async () => { const t = await locateTools(TOOLS); return AGENTS.filter(a => agentBinary(a, t)).map(a => a.name); }}); aiLimits.start();
process.on('exit', () => usage.stopAll());

const GENERIC = new Set(['MainThread', 'node', 'python', 'python3', 'bun', 'deno', 'java', 'ruby', 'perl']), base = p => p.split('/').pop();
async function describe(proc) {
  if (!GENERIC.has(proc.name)) return proc;
  const argv = (await readFile(`/proc/${proc.pid}/cmdline`, 'utf8').catch(() => '')).split('\0').filter(Boolean);
  if (!argv.length) return proc;
  const script = argv.slice(1).find(a => !a.startsWith('-'));
  return {...proc, name: `${base(argv[0])}${script ? ' ' + base(script) : ''}`.slice(0, 48)};
}

let dockerCache=null;
async function readDocker(binary){
 if(!binary)return {ok:false,output:'',error:'Not installed'};
 if(dockerCache&&Date.now()-dockerCache.at<15000)return dockerCache.value;
 const value=await run(binary,['ps','-a','--format','{{json .}}']);
 dockerCache={at:Date.now(),value};return value;
}
function diskFromStatfs({blocks,bfree,bavail,bsize}){const used=blocks-bfree;return {total:blocks*bsize,used:used*bsize,percent:used+bavail?Math.round(used/(used+bavail)*100):0};}
function collect({refreshDocker=false}={}){
 if(collecting)return refreshDocker?collecting.then(()=>collect({refreshDocker:true})):collecting;
 if(refreshDocker)dockerCache=null;
 collecting=collectSnapshot().finally(()=>{collecting=null;});return collecting;
}
async function collectSnapshot(){
  const now = os.cpus(); let idle = 0, total = 0;
  now.forEach((c, i) => { const p = previous[i] || c; idle += c.times.idle - p.times.idle; for (const k in c.times) total += c.times[k] - p.times[k]; });
  previous = now;
  const cpu = total ? Math.round((1 - idle / total) * 1000) / 10 : 0, tools = await locateTools(TOOLS);
  const boottime = os.uptime(), monotonic = Number(process.hrtime.bigint()) / 1e9, asleep = Math.max(0, boottime - monotonic);
  const checkOllama = !!tools.ollama || ollamaCheck.online || Date.now() - ollamaCheck.at >= 30000;
  const [docker, tmux, ps, disk, models, net, mem, gpu, disks, energy, periods] = await Promise.all([
    readDocker(tools.docker), tools.tmux ? run(tools.tmux, ['list-sessions', '-F', '#{session_windows}|#{session_attached}|#{session_created}|#{session_name}']) : {ok: false, output: '', error: 'Not installed'},
    run('ps', ['-eo', 'pid,pcpu,pmem,etimes,comm', '--sort=-pcpu']), statfs('/').then(diskFromStatfs).catch(() => null),
    checkOllama ? fetch('http://127.0.0.1:11434/api/ps', {signal: AbortSignal.timeout(2500)}).then(r => r.ok ? r.json() : Promise.reject()).then(v => { ollamaCheck = {at: Date.now(), online: true}; return v; }, () => { ollamaCheck = {at: Date.now(), online: false}; return null; }) : null,
    readFile('/proc/net/dev', 'utf8').catch(() => ''), readFile('/proc/meminfo', 'utf8').catch(() => ''),
    readGpus(), readDisks().catch(e => ({available: false, error: e.message, items: []})), readEnergy(),
    sleepPeriods(asleep).catch(() => []),
  ]);
  const processes = ps.output.split('\n').slice(1).map(s => { const [pid, c, m, e, ...n] = s.trim().split(/\s+/); return {pid: Number(pid), name: n.join(' '), cpu: Number(c) || 0, memory: Number(m) || 0, elapsed: Number(e) || 0}; }).filter(p => Number.isInteger(p.pid) && p.name);
  const available = Number(mem.match(/MemAvailable:\s+(\d+)/)?.[1] || os.freemem() / 1024) * 1024;
  const memory = {used: TOTAL_MEM - available, total: TOTAL_MEM, percent: Math.round((1 - available / TOTAL_MEM) * 100)};
  const network = net.split('\n').slice(2).filter(l => !l.trim().startsWith('lo:')).reduce((a, l) => { const v = l.split(':')[1]?.trim().split(/\s+/); if (v) { a.rx += Number(v[0]); a.tx += Number(v[8]); } return a; }, {rx: 0, tx: 0});
  const t = Date.now(), last = history.at(-1), old = last && t - last.at <= 30000 ? last : undefined;
  const point = {at: t, cpu, memory: memory.percent, rx: network.rx, tx: network.tx, download: old ? Math.max(0, (network.rx - old.rx) / ((t - old.at) / 1000)) : 0, upload: old ? Math.max(0, (network.tx - old.tx) / ((t - old.at) / 1000)) : 0, ...(gpu.items[0] ? {gpu: gpu.items[0].utilization, vram: gpu.items[0].memory?.percent ?? null} : {}), ...(energy.configured ? {power: energy.available ? energy.watts : null} : {})};
  history.push(point); history = history.filter(p => t - p.at <= 900000).slice(-180);
  const topProcs = await Promise.all(processes.slice(0, 12).map(describe));
  snapshot = {at: t, sleep: {awake: monotonic, asleep, bootAt: t - boottime * 1000, count: periods.length, periods: periods.slice(-14)},
    hostname: HOSTNAME, user: USERNAME, platform: PLATFORM, cpuModel: now[0]?.model, cores: now.length, cpu, memory, disk, uptime: boottime, load: os.loadavg(), network: point, history,
    interfaces: Object.entries(os.networkInterfaces()).flatMap(([name, list]) => (list || []).filter(a => !a.internal && a.family === 'IPv4').map(a => ({name, address: a.address}))),
    containers: {available: docker.ok, error: docker.error, items: docker.output ? docker.output.split('\n').map(l => JSON.parse(l)) : []},
    sessions: {available: tmux.ok || tmux.error?.includes('no server running') || tmux.error?.includes('No such file'), error: tmux.error, items: tmux.output ? tmux.output.split('\n').map(l => { const [w, a, c, ...rest] = l.split('|'); return {name: rest.join('|'), windows: Number(w), attached: Number(a), created: Number(c)}; }).filter(s => s.name) : []},
    agents: agentSnapshot(processes, tools), models: models?.models || [], ollamaOnline: !!models, processes: topProcs, gpu, disks: {...disks, setupCommand: config.setupCommand}, energy, events};
  snapshot.features = resolveFeatures(detectFeatures({...featureConfig, which: Object.fromEntries(Object.entries(tools).map(([n, p]) => [n, !!p])), containers: snapshot.containers, ollamaOnline: !!models, gpu}), config.features);
}

checkAlerts().catch(() => {}); setInterval(() => { checkAlerts(); }, 20000).unref();
startUpdateChecks(); startEnergyLog(); startPowerProfiles();
collect().catch(() => {}); setInterval(() => { if (Date.now() - lastViewed <= 20000) collect().catch(() => {}); }, 5000).unref();
// Fresh-enough snapshots are refreshed in the background; after an idle spell (polling stopped) wait so the first view isn't stale.
const markViewed = async () => {
  lastViewed = Date.now();
  if (!snapshot) return;
  const age = Date.now() - snapshot.at;
  if (age > 20000) await collect().catch(() => {}); else if (age > 6000) collect().catch(() => {});
};

const contentSecurityPolicy = connectSrc => `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src ${connectSrc}; manifest-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`;
const SECURITY_HEADERS = {'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': contentSecurityPolicy("'self'")};
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.woff2': 'font/woff2'};
const acceptsGzip = req => /\bgzip\b/i.test(req?.headers?.['accept-encoding'] || '');
const sendBuf = (res, status, buf, gz, req) => {
  const useGz = gz && acceptsGzip(req);
  const body = useGz ? gz : buf;
  const vary = useGz ? [res.getHeader('Vary'), 'Accept-Encoding'].filter(Boolean).join(', ') : undefined;
  res.writeHead(status, {...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': body.length, ...(useGz ? {'Content-Encoding': 'gzip', Vary: vary} : {})});
  res.end(body);
};
const send = (res, status, data, req) => {
  const buf = Buffer.from(JSON.stringify(data));
  const gz = buf.length > 1024 && acceptsGzip(req) ? gzipSync(buf, {level: 1}) : null;
  sendBuf(res, status, buf, gz, req);
};

let statusCache = {key: '', data: null, buf: null, gz: null};
async function getStatusEntry() {
  if (!snapshot) await collect();
  const [unread, sp, ai] = [await unreadAlerts().catch(() => 0), space.status().map(({mount, percent, level, forecast}) => ({mount, percent, level, daysLeft: forecast?.daysLeft ?? null})), aiLimits.status()];
  const upd = updateAvailable();
  const key = `${snapshot.at}|${eventsRev}|${unread}|${upd}|${JSON.stringify(sp)}|${JSON.stringify(ai)}`;
  if (statusCache.key !== key) {
    const data = {...snapshot, history: snapshot.history.slice(), events: snapshot.events.slice(), space: sp, aiLimits: ai, token, version: VERSION, updateAvailable: upd, alertsUnread: unread};
    const buf = Buffer.from(JSON.stringify(data));
    statusCache = {key, data, buf, gz: buf.length > 1024 ? gzipSync(buf, {level: 1}) : null};
  }
  return statusCache;
}

async function sendStatus(res, req) {
  const {buf, gz} = await getStatusEntry();
  sendBuf(res, 200, buf, gz, req);
}

const staticCache = new Map();
async function serveStatic(res, req, pathname, headers = {}) {
  const root = resolve(ROOT, 'dist'), file = resolve(root, '.' + decodeURIComponent(pathname));
  if (!file.startsWith(root + '/') && file !== root) return send(res, 403, {error: 'Forbidden'}, req);
  const immutable = pathname.startsWith('/assets/');
  let target = file, entry = staticCache.get(target);
  const now = Date.now();
  if (!entry || (!immutable && now - entry.checkedAt > 2000)) {
    let st = await stat(target).catch(() => null);
    if (!st?.isFile()) { target = resolve(root, 'index.html'); st = await stat(target); }
    entry = staticCache.get(target);
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
      const buf = await readFile(target);
      const gz = buf.length > 1024 ? gzipSync(buf, {level: 6}) : null;
      const etag = `"${createHash('sha1').update(buf).digest('base64url').slice(0, 16)}"`;
      entry = {buf, gz: gz && gz.length < buf.length ? gz : null, etag, mtimeMs: st.mtimeMs, size: st.size, checkedAt: now, mime: MIME[extname(target)] || 'application/octet-stream'};
      staticCache.set(target, entry);
    } else {
      entry.checkedAt = now;
    }
  }
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, {...SECURITY_HEADERS, ...headers, ETag: entry.etag, 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache'});
    res.end(); return;
  }
  const useGz = entry.gz && acceptsGzip(req), body = useGz ? entry.gz : entry.buf;
  res.writeHead(200, {...SECURITY_HEADERS, ...headers, 'Content-Type': entry.mime, 'Content-Length': body.length, ETag: entry.etag,
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache', ...(useGz ? {'Content-Encoding': 'gzip', Vary: 'Accept-Encoding'} : {})});
  res.end(body);
}

const GET_ROUTES = {
  '/api/power': () => getPowerState(), '/api/energy': () => getEnergy(), '/api/profile': () => getPowerProfile(),
  '/api/advisor': () => getAdvice(), '/api/desktop': () => getDesktop(), '/api/machine': () => getMachine(),
  '/api/update': () => updateStatus(), '/api/storage/trash': () => usage.trash.list(),
  '/api/alerts': async () => { await checkAlerts(); return getAlerts(); },
  '/api/traffic': u => getTraffic(u.searchParams.get('site') || undefined, u.searchParams.get('range') || undefined),
  '/api/ai/limits': u => aiLimits.get({refresh: u.searchParams.get('refresh') === '1'}),
  '/api/storage': async () => {
    const list = await usage.list(), levels = space.status();
    for (const m of list.mounts) {
      const s = levels.find(x => x.mount === m.mount);
      m.space = s ? {percent: s.percent, level: s.level, forecast: s.forecast} : null;
      if (s && s.level !== 'ok') m.space.suggest = (await usage.candidates(m.mount, {checkOpen: false}).catch(() => ({items: []}))).items.slice(0, 3).map(({path, bytes, label}) => ({path, bytes, label}));
    }
    return list;
  },
  '/api/storage/cleanup': async u => {
    const mount = u.searchParams.get('mount'), [tools, candidates, growth, meta, deletedOpen] = await Promise.all([cleanup.measureAll(u.searchParams.get('refresh') === '1'), usage.candidates(mount), usage.growth(mount), usage.scanMeta(mount), space.deletedOpen(mount)]);
    return {tools, candidates, growth, deletedOpen, gap: meta?.fsUsed != null ? {fsUsed: meta.fsUsed, scanned: meta.bytes, errors: meta.errors, stoppedEarly: !!meta.stoppedEarly, at: meta.scannedAt} : null, home: os.homedir()};
  },
  '/api/storage/item': u => usage.item(u.searchParams.get('mount'), u.searchParams.get('path') || '/'),
  '/api/storage/tree': u => usage.tree(u.searchParams.get('mount'), u.searchParams.get('path') || '/', u.searchParams.get('depth')),
};

const STORAGE_POST = {
  scan: p => usage.start(p.mount), cancel: p => usage.cancel(p.mount), cleanup: p => cleanup.run(p.tool, p.arg),
  'delete-prepare': p => usage.prepareDelete(p.mount, p.path), delete: p => usage.remove(p.id, p.mode, p.password),
  'delete-prepare-many': p => usage.prepareMany(p.mount, p.paths), 'delete-many': p => usage.removeMany(p.id, p.mode, p.password),
  'trash-restore': p => usage.trash.restore(p.id), 'trash-purge': p => usage.trash.purge(p.id, p.password),
};

async function handlePost(pathname, p) {
  if (pathname === '/api/update') {
    if (p.action === 'check') { await checkForUpdate(true); return updateStatus(); }
    if (p.action === 'apply') { const st = await applyUpdate(); record(`Updating Homebase to ${st.job?.version}`); return st; }
    throw Error('Unsupported action');
  }
  if (pathname === '/api/machine') { const out = await machineAction(p.action, p.password); record(p.action === 'reboot' ? 'Machine restart requested' : p.action === 'sleep' ? `Machine sleep requested${out.wakeTime ? ` (wake at ${out.wakeTime})` : ''}` : 'Machine power off requested'); return out; }
  if (pathname === '/api/storage') { if (!STORAGE_POST[p.action]) throw Error('Unsupported action'); return STORAGE_POST[p.action](p); }
  if (pathname === '/api/alerts') return updateAlerts(p);
  if (pathname === '/api/traffic/control') { const c = await updateControl(p); record(`traffic: ${p.action} ${p.sid || p.ip}`); return c; }
  if (pathname === '/api/profile') { const pr = await savePowerProfile(p); record(`Power profile: ${pr.settings.mode}`); return pr; }
  if (pathname === '/api/power') { const pw = await savePowerSettings(p); record('Sleep settings updated'); return pw; }
  const {kind, id, action, pid} = p;
  if (kind === 'desktop') { if (!['on', 'off'].includes(action)) throw Error('Unsupported action'); const out = await desktopAction(action); record(`desktop: turned ${action}`); return out; }
  if (kind === 'retired') {
    if (typeof id !== 'string' || !['user', 'system'].includes(p.scope)) throw Error('Unsupported action');
    const out = await retiredAction(id, p.scope, action, {serviceManage: (await getPowerState(true)).serviceManage});
    record(`retired service: ${action} ${id} (${p.scope})`); await getPowerState(true); return out;
  }
  if (!snapshot) await collect();
  if (kind === 'service' || kind === 'agent') {
    let out;
    if (kind === 'service') out = await serviceAction(id, action);
    else if (action === 'start' && LAUNCHABLE.includes(id)) out = await startAgent(snapshot, id);
    else if (action === 'stop' && LAUNCHABLE.includes(id) && (pid === undefined || Number.isInteger(pid))) out = await stopAgent(snapshot, id, pid);
    else if (id === 'ollama' && ['start', 'stop', 'restart'].includes(action)) out = await serviceAction('system:ollama.service', action);
    else throw Error('Unsupported action');
    record(`${kind}: ${action} ${id}${pid ? ` (PID ${pid})` : ''}`); await collect(); return out;
  }
  let r;
  if (kind === 'docker' && ['start', 'stop', 'restart', 'logs'].includes(action) && snapshot.containers.items.some(c => c.ID === id)) r = await run('docker', action === 'logs' ? ['logs', '--tail', '80', id] : [action, id]);
  else if (kind === 'tmux' && action === 'create' && typeof id === 'string' && SESSION_NAME.test(id)) r = await tmuxNew(id);
  else if (kind === 'tmux' && action === 'kill' && snapshot.sessions.items.some(s => s.name === id)) r = await tmuxKill(id);
  else if (kind === 'tmux' && action === 'capture' && snapshot.sessions.items.some(s => s.name === id)) r = await run('tmux', ['capture-pane', '-p', '-t', `=${id}:`, '-S', '-80']);
  else throw Error('Unsupported action or unknown resource');
  if (!r.ok) throw Error(r.error);
  if (action !== 'logs' && action !== 'capture') record(`${kind}: ${action} ${id}`);
  await collect({refreshDocker: kind === 'docker'}); return {output: r.output};
}

const POST_PATHS = new Set(V1_POST.filter(suffix => !['fleet/origins', 'setup', 'settings'].includes(suffix)).map(suffix => `/api/${suffix}`));

function checkToken(headers) {
  const supplied = Buffer.from(String(headers['x-server-token'] || '')), expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    return {ok: false, status: 415, code: 'unsupported_media_type', message: 'Expected application/json'};
  }
  const chunks = [];
  let size = 0;
  // Keep the HTTP socket open so an early exit can send a 413 response.
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > 32768) return {ok: false, status: 413, code: 'too_large', message: 'Request too large'};
    chunks.push(chunk);
  }
  try { return {ok: true, payload: JSON.parse(Buffer.concat(chunks, size).toString())}; }
  catch { return {ok: false, status: 400, code: 'bad_request', message: 'Invalid JSON'}; }
}

const liveTailscale = {origin: config.tailscale.origin, login: config.tailscale.login};
let serveServer = null;
const discovery = createDiscovery({enabled: config.discovery.enabled, remoteOrigin: liveTailscale.origin});
const fleetOrigins = createFleetOrigins({configPath: CONFIG_PATH, initialOrigins: config.access.allowedOrigins});
const currentPairingUrl = targetOrigin => {
  const endpoint = liveTailscale.origin ?? null;
  if (!identity || !endpoint) return null;
  try {
    return buildPairingUrl({hostId: identity.hostId, displayName: identity.displayName, endpoint}, targetOrigin ?? fleetOrigins.list()[0] ?? endpoint);
  } catch {
    return null;
  }
};
const setup = createSetup({
  root: ROOT,
  configPath: CONFIG_PATH,
  socketPath: config.tailscale.socket,
  powerHelper: config.powerHelper,
  getRootIntegration: async () => (await updateStatus()).rootIntegration,
  getCurrentTailscale: () => liveTailscale,
  onTailscaleConfigured: async ({origin, login}) => {
    liveTailscale.origin = origin;
    liveTailscale.login = login;
    record(`Tailscale remote access enabled: ${origin}`);
    if (!serveServer?.listening) await startServe();
  },
  getFleetOrigins: () => fleetOrigins.list(),
  getPairingUrl: () => currentPairingUrl(),
});
const v1 = createV1Router({
  identity, agentVersion: VERSION, platform: PLATFORM,
  features: () => snapshot?.features ?? resolveFeatures(detectFeatures({...featureConfig, which: {}}), config.features),
  legacyGet: (pathname, url) => GET_ROUTES[pathname](url),
  statusObject: async () => (await getStatusEntry()).data,
  summary: async () => {
    if (!snapshot) await collect();
    else if (Date.now() - snapshot.at > 15_000) await collect().catch(() => {});
    const {uptime, cpu, memory: {percent, used, total}, disk} = snapshot;
    return {
      displayName: identity?.displayName ?? HOSTNAME,
      uptime,
      cpu: {percent: cpu},
      memory: {percent, used, total},
      disk: disk ? {...disk, mount: '/'} : null,
    };
  },
  discovery: opts => discovery.list(opts),
  fleetOrigins: {
    get: async () => ({origins: fleetOrigins.list(), endpoint: liveTailscale.origin ?? null, pairingUrl: currentPairingUrl()}),
    post: async payload => {
      if (payload?.action === 'add') {
        const {origin, origins} = await fleetOrigins.add(payload.origin);
        record(`Fleet origin allowed: ${origin}`);
        return {origins, endpoint: liveTailscale.origin ?? null, pairingUrl: currentPairingUrl(origin)};
      }
      if (payload?.action === 'remove') {
        const {origin, origins} = await fleetOrigins.remove(payload.origin);
        record(`Fleet origin removed: ${origin}`);
        return {origins, endpoint: liveTailscale.origin ?? null};
      }
      throw new Error('Unsupported action');
    },
  },
  setup: {
    status: setup.status,
    // Tailscale setup writes the same config file as settings and fleet origins.
    run: payload => payload?.action === 'tailscale' ? serializeConfigOperation(() => setup.run(payload)) : setup.run(payload),
  },
  settings: createSettings({configPath: CONFIG_PATH, hostname: HOSTNAME, audit}),
  legacyPost: handlePost,
  checkToken,
  authorize,
});
const v1Host = {hostId: identity?.hostId ?? null};

async function handle(req, res, transport) {
  const url = URL.parse(req.url, 'http://localhost');
  const pathname = url?.pathname ?? '';
  const {method} = req;
  const allowedOrigins = fleetOrigins.list();
  const cors = transport === 'serve' ? corsHeaders({method, pathname, origin: req.headers.origin, allowedOrigins}) : null;
  if (cors) for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
  const preflight = cors !== null && method === 'OPTIONS';
  const isV1 = pathname.startsWith('/api/v1/');
  const isSettings = pathname === '/api/v1/settings';
  let actor, attemptedLogin, payload, auditError;
  const reply = (status, data) => {
    if (status >= 400) auditError = isV1 ? data.error.message : data.error;
    return send(res, status, data, req);
  };
  const readRequestBody = async () => {
    const body = await readBody(req);
    if (body.ok) payload = body.payload;
    return body;
  };
  try {
    const access = requestAccess(req.headers, {
      transport,
      uid: transport === 'tcp' ? await socketUid(req.socket) : undefined,
      pathname,
      method,
      remoteOrigin: liveTailscale.origin,
      owner: liveTailscale.login,
      allowedOrigins,
    });
    if (!access.allowed) {
      attemptedLogin = access.attemptedLogin;
      return reply(403, isV1 ? errorEnvelope(v1Host, 'forbidden', access.error) : {error: access.error});
    }
    actor = access.actor;
    if (preflight) return res.writeHead(204, SECURITY_HEADERS).end();
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      if (!((method === 'GET' || method === 'OPTIONS') && (FLEET_READ_PATHS.includes(pathname) || pathname === '/api/v1/discovery' || pathname === '/api/v1/fleet/origins' || pathname === '/api/v1/setup' || isSettings))) await markViewed();
      if (isV1) {
        const {status, body} = await v1.handle({method, pathname, url, headers: req.headers, readBody: readRequestBody, actor});
        return reply(status, body);
      }

      const post = method === 'POST' && POST_PATHS.has(pathname);
      const get = method === 'GET' && (pathname === '/api/status' || Object.hasOwn(GET_ROUTES, pathname));
      if (!get && !post) return reply(404, {error: 'Not found'});
      if (post) {
        if (!checkToken(req.headers)) return reply(403, {error: 'Refresh the dashboard and try again'});
        const body = await readRequestBody();
        if (!body.ok) return reply(body.status, {error: body.message});
      }

      const permission = authorize(actor, method, pathname, payload);
      if (!permission.allowed) return reply(403, {code: 'forbidden', error: permission.error});
      try {
        if (post) return reply(200, await handlePost(pathname, payload));
        if (pathname === '/api/status') return await sendStatus(res, req);
        return reply(200, await GET_ROUTES[pathname](url));
      } catch (error) {
        return reply(400, {error: String(error?.message ?? error)});
      }
    }
    if (pathname === '/fleet' || pathname === '/fleet.html') {
      const connectSrc = fleetConnectSrc({remoteOrigin: liveTailscale.origin, transport});
      return await serveStatic(res, req, '/fleet.html', {'Content-Security-Policy': contentSecurityPolicy(connectSrc)});
    }
    await serveStatic(res, req, url.pathname);
  } catch {
    const message = 'Unable to complete request';
    reply(500, isV1 ? errorEnvelope(v1Host, 'internal', message) : {error: message});
  } finally {
    const status = res.statusCode;
    const settingsSaveAudited = isSettings && method === 'POST' && status === 200 && payload?.action === 'save';
    if (!settingsSaveAudited && !(preflight && status === 204) && (method === 'POST' || status === 403)) {
      audit.record({
        actor: actor ? actor.login ?? 'local' : 'unknown', role: actor?.role ?? null,
        attemptedLogin, transport, method, path: pathname, payload: isSettings ? undefined : payload,
        outcome: status === 403 ? 'denied' : status >= 400 ? 'error' : 'ok',
        error: isSettings ? undefined : auditError ?? (status === 403 ? 'Forbidden' : undefined),
      });
    }
  }
}

async function startServe() {
  if (serveServer?.listening) return;
  const serve = http.createServer((req, res) => handle(req, res, 'serve'));
  const logError = e => console.error(`Homebase: Tailscale socket unavailable: ${e.message.replace(/[\r\n]+/g, ' ')}`);
  try {
    const socketPath = await prepareServeSocket(config.tailscale.socket);
    await listenServeSocket(serve, socketPath);
    serveServer = serve;
    const {dev, ino} = lstatSync(socketPath);
    const removeSocket = () => {
      try {
        const entry = lstatSync(socketPath);
        if (entry.isSocket() && entry.dev === dev && entry.ino === ino) unlinkSync(socketPath);
      } catch {}
    };
    process.on('exit', removeSocket);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      removeSocket();
      process.kill(process.pid, signal);
    });
    serve.on('error', logError);
  } catch (e) {
    if (serve.listening) serve.close();
    logError(e);
  }
}

http.createServer((req, res) => handle(req, res, 'tcp')).listen(config.port, '127.0.0.1', () => {
  console.log(`Homebase agent: http://127.0.0.1:${config.port}`);
  if (config.tailscale.origin && (config.tailscale.login || Object.keys(config.access.roles).length)) startServe();
});
