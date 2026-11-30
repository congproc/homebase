import {requestAccess, socketUid} from './access.mjs';
import {config, ROOT} from './config.mjs';
import {getPowerState, savePowerSettings} from './services.mjs';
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
import {readFile, stat, statfs} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve, extname} from 'node:path';
import {randomBytes, timingSafeEqual} from 'node:crypto';

const exec = promisify(execFile), token = randomBytes(32).toString('hex'), TOOLS = ['docker', 'tmux'];
const run = async (bin, args = []) => { try { return {ok: true, output: (await exec(bin, args, {timeout: 6000, maxBuffer: 2 * 1024 * 1024})).stdout.trim()}; } catch (e) { return {ok: false, output: '', error: e.code === 'ENOENT' ? 'Not installed' : e.stderr?.trim() || e.message}; } };
let previous = os.cpus(), history = [], snapshot, collecting = null, sleepCache = {at: 0, periods: []}, lastViewed = 0;
const events = [], record = message => { events.unshift({message, at: Date.now()}); events.splice(30); };
record('Local monitoring started');

async function sleepPeriods() {
  if (Date.now() - sleepCache.at < 60000) return sleepCache.periods;
  const r = await run('journalctl', ['-b', '-k', '--no-pager', '-o', 'short-unix', '--grep', 'PM: suspend (entry|exit)']);
  const periods = []; let open = null;
  for (const line of r.output.split('\n')) {
    const t = Number(line.split(' ')[0]) * 1000;
    if (!t) continue;
    if (line.includes('suspend entry')) open = t; else if (line.includes('suspend exit') && open) { periods.push({from: open, to: t}); open = null; }
  }
  return (sleepCache = {at: Date.now(), periods}).periods;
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
  const [docker, tmux, ps, disk, models, net, mem, gpu, disks, energy] = await Promise.all([
    readDocker(tools.docker), tools.tmux ? run(tools.tmux, ['list-sessions', '-F', '#{session_windows}|#{session_attached}|#{session_created}|#{session_name}']) : {ok: false, output: '', error: 'Not installed'},
    run('ps', ['-eo', 'pid,pcpu,pmem,etimes,comm', '--sort=-pcpu']), statfs('/').then(diskFromStatfs).catch(() => null),
    fetch('http://127.0.0.1:11434/api/ps', {signal: AbortSignal.timeout(2500)}).then(r => r.ok ? r.json() : Promise.reject()).catch(() => null),
    readFile('/proc/net/dev', 'utf8').catch(() => ''), readFile('/proc/meminfo', 'utf8').catch(() => ''),
    readGpus(), readDisks().catch(e => ({available: false, error: e.message, items: []})), readEnergy(),
  ]);
  const processes = ps.output.split('\n').slice(1).map(s => { const [pid, c, m, e, ...n] = s.trim().split(/\s+/); return {pid: Number(pid), name: n.join(' '), cpu: Number(c) || 0, memory: Number(m) || 0, elapsed: Number(e) || 0}; }).filter(p => Number.isInteger(p.pid) && p.name);
  const available = Number(mem.match(/MemAvailable:\s+(\d+)/)?.[1] || os.freemem() / 1024) * 1024;
  const memory = {used: os.totalmem() - available, total: os.totalmem(), percent: Math.round((1 - available / os.totalmem()) * 100)};
  const network = net.split('\n').slice(2).filter(l => !l.trim().startsWith('lo:')).reduce((a, l) => { const v = l.split(':')[1]?.trim().split(/\s+/); if (v) { a.rx += Number(v[0]); a.tx += Number(v[8]); } return a; }, {rx: 0, tx: 0});
  const t = Date.now(), last = history.at(-1), old = last && t - last.at <= 30000 ? last : undefined;
  const point = {at: t, cpu, memory: memory.percent, rx: network.rx, tx: network.tx, download: old ? Math.max(0, (network.rx - old.rx) / ((t - old.at) / 1000)) : 0, upload: old ? Math.max(0, (network.tx - old.tx) / ((t - old.at) / 1000)) : 0, ...(gpu.items[0] ? {gpu: gpu.items[0].utilization, vram: gpu.items[0].memory?.percent ?? null} : {}), ...(energy.configured ? {power: energy.available ? energy.watts : null} : {})};
  history.push(point); history = history.filter(p => t - p.at <= 900000).slice(-180);
  const boottime = os.uptime(), monotonic = Number(process.hrtime.bigint()) / 1e9, periods = await sleepPeriods().catch(() => []);
  snapshot = {at: t, sleep: {awake: monotonic, asleep: Math.max(0, boottime - monotonic), bootAt: t - boottime * 1000, count: periods.length, periods: periods.slice(-14)},
    hostname: os.hostname(), user: os.userInfo().username, platform: `${os.type()} ${os.release()}`, cpuModel: now[0]?.model, cores: now.length, cpu, memory, disk, uptime: boottime, load: os.loadavg(), network: point, history,
    interfaces: Object.entries(os.networkInterfaces()).flatMap(([name, list]) => (list || []).filter(a => !a.internal && a.family === 'IPv4').map(a => ({name, address: a.address}))),
    containers: {available: docker.ok, error: docker.error, items: docker.output ? docker.output.split('\n').map(l => JSON.parse(l)) : []},
    sessions: {available: tmux.ok || tmux.error?.includes('no server running') || tmux.error?.includes('No such file'), error: tmux.error, items: tmux.output ? tmux.output.split('\n').map(l => { const [w, a, c, ...rest] = l.split('|'); return {name: rest.join('|'), windows: Number(w), attached: Number(a), created: Number(c)}; }).filter(s => s.name) : []},
    agents: agentSnapshot(processes, tools), models: models?.models || [], ollamaOnline: !!models, processes: await Promise.all(processes.slice(0, 12).map(describe)), gpu, disks: {...disks, setupCommand: config.setupCommand}, energy, events};
  snapshot.features = resolveFeatures(detectFeatures({which: Object.fromEntries(Object.entries(tools).map(([n, p]) => [n, !!p])), containers: snapshot.containers, ollamaOnline: !!models, gpu, sites: config.traffic.sites.length, plugHost: config.energy.tapo?.host}), config.features);
}

await checkAlerts(); setInterval(() => { checkAlerts(); }, 20000).unref();
startUpdateChecks(); startEnergyLog(); startPowerProfiles();
await collect(); setInterval(() => { if (Date.now() - lastViewed <= 20000) collect().catch(() => {}); }, 5000).unref();
const markViewed = async () => { lastViewed = Date.now(); if (Date.now() - (snapshot?.at || 0) > 6000) await collect().catch(() => {}); };

const SECURITY_HEADERS = {'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'"};
const MIME = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.woff2': 'font/woff2'};
const send = (res, status, data) => { res.writeHead(status, {...SECURITY_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify(data)); };

const GET_ROUTES = {
  '/api/power': () => getPowerState(), '/api/energy': () => getEnergy(), '/api/profile': () => getPowerProfile(),
  '/api/advisor': () => getAdvice(), '/api/desktop': () => getDesktop(), '/api/machine': () => getMachine(),
  '/api/update': () => updateStatus(), '/api/storage/trash': () => usage.trash.list(),
  '/api/alerts': async () => { await checkAlerts(); return getAlerts(); },
  '/api/traffic': u => getTraffic(u.searchParams.get('site') || undefined, u.searchParams.get('range') || undefined),
  '/api/ai/limits': u => aiLimits.get({refresh: u.searchParams.get('refresh') === '1'}),
  '/api/status': async () => ({...snapshot, space: space.status().map(({mount, percent, level, forecast}) => ({mount, percent, level, daysLeft: forecast?.daysLeft ?? null})), aiLimits: aiLimits.status(), token, version: VERSION, updateAvailable: updateAvailable(), alertsUnread: await unreadAlerts().catch(() => 0)}),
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
  if (pathname === '/api/machine') { const out = await machineAction(p.action, p.password); record(p.action === 'reboot' ? 'Machine restart requested' : 'Machine power off requested'); return out; }
  if (pathname === '/api/storage') { if (!STORAGE_POST[p.action]) throw Error('Unsupported action'); return STORAGE_POST[p.action](p); }
  if (pathname === '/api/alerts') return updateAlerts(p);
  if (pathname === '/api/traffic/control') { const c = await updateControl(p); record(`traffic: ${p.action} ${p.sid || p.ip}`); return c; }
  if (pathname === '/api/profile') { const pr = await savePowerProfile(p); record(`Power profile: ${pr.settings.mode}`); return pr; }
  if (pathname === '/api/power') { const pw = await savePowerSettings(p); record('Sleep settings updated'); return pw; }
  const {kind, id, action, pid} = p;
  if (kind === 'desktop') { if (!['on', 'off'].includes(action)) throw Error('Unsupported action'); const out = await desktopAction(action); record(`desktop: turned ${action}`); return out; }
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

const POST_PATHS = new Set(['/api/action', '/api/power', '/api/profile', '/api/traffic/control', '/api/alerts', '/api/update', '/api/machine', '/api/storage']);
http.createServer(async (req, res) => {
  try {
    const access = requestAccess(req.headers, {uid: await socketUid(req.socket)});
    if (!access.allowed) return send(res, 403, {error: access.error});
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      await markViewed();
      if (req.method === 'GET' && GET_ROUTES[url.pathname]) {
        try { return send(res, 200, await GET_ROUTES[url.pathname](url)); } catch (e) { return send(res, 400, {error: e.message}); }
      }
      if (req.method === 'POST' && POST_PATHS.has(url.pathname)) {
        const sup = Buffer.from(String(req.headers['x-server-token'] || '')), exp = Buffer.from(token);
        if (sup.length !== exp.length || !timingSafeEqual(sup, exp)) return send(res, 403, {error: 'Refresh the dashboard and try again'});
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, {error: 'Expected application/json'});
        let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 32768) return send(res, 413, {error: 'Request too large'}); }
        let payload; try { payload = JSON.parse(body); } catch { return send(res, 400, {error: 'Invalid JSON'}); }
        try { return send(res, 200, await handlePost(url.pathname, payload)); } catch (e) { return send(res, 400, {error: e.message}); }
      }
      return send(res, 404, {error: 'Not found'});
    }
    const root = resolve(ROOT, 'dist'), file = resolve(root, '.' + decodeURIComponent(url.pathname));
    if (!file.startsWith(root + '/') && file !== root) return send(res, 403, {error: 'Forbidden'});
    let target = file; try { if (!(await stat(target)).isFile()) target = resolve(root, 'index.html'); } catch { target = resolve(root, 'index.html'); }
    res.writeHead(200, {...SECURITY_HEADERS, 'Content-Type': MIME[extname(target)] || 'application/octet-stream', 'Cache-Control': url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'});
    res.end(await readFile(target));
  } catch { send(res, 500, {error: 'Unable to complete request'}); }
}).listen(config.port, '127.0.0.1', () => console.log(`Homebase agent: http://127.0.0.1:${config.port}`));
