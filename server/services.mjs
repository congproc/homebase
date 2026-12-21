// Hosted systemd services inventory and night-sleep power schedule state.
import {readdir, readFile, access} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import os from 'node:os';
import net from 'node:net';
import {config as settings} from './config.mjs';
import {sudoAllows} from './sudo.mjs';
import {missingPaths, helperSupportsManage, manageRefusal, listAllRetired} from './service-manage.mjs';

const tcpOpen = port => new Promise(resolve => { const c = net.connect({host: '127.0.0.1', port, timeout: 2000}); c.once('connect', () => { c.destroy(); resolve(true); }); c.once('timeout', () => { c.destroy(); resolve(false); }); c.once('error', () => resolve(false)); });
const exec = (file, args, input) => new Promise(resolve => {
  const c = execFile(file, args, {timeout: 20000, maxBuffer: 1024 * 1024}, (e, out, err) => resolve({ok: !e, output: out.trim(), error: e ? (err.trim() || e.message) : undefined}));
  if (input !== undefined) c.stdin.end(input);
});
const parseKV = text => Object.fromEntries(text.split('\n').filter(l => l.includes('=')).map(l => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
const PROPS = ['Result', 'ExecMainStatus', 'ExecMainStartTimestamp', 'ExecMainExitTimestamp', 'TriggeredBy', 'Id', 'Description', 'LoadState', 'ActiveState', 'SubState', 'MainPID', 'MemoryCurrent', 'CPUUsageNSec', 'ActiveEnterTimestamp', 'UnitFileState', 'Restart', 'Type', 'ExecStart', 'WorkingDirectory'];
const SHOW_BATCH_SIZE = 32;
const known = settings.services;
let cached, lastRead = 0, inflight = null;

async function showUnits(scope, units) {
  const prefix = [...(scope === 'user' ? ['--user'] : []), 'show'];
  const properties = PROPS.map(p => '--property=' + p);
  const show = names => exec('systemctl', [...prefix, ...names, ...properties]);
  const byUnit = new Map();
  for (let i = 0; i < units.length; i += SHOW_BATCH_SIZE) {
    const batch = units.slice(i, i + SHOW_BATCH_SIZE), r = await show(batch);
    const blocks = r.output ? r.output.split(/\n{2,}/) : [];
    // A failed command can leave a truncated final block.
    if (!r.ok) blocks.pop();
    for (const block of blocks) {
      const props = parseKV(block);
      if (batch.includes(props.Id)) byUnit.set(props.Id, {props});
    }
    await Promise.all(batch.filter(unit => !byUnit.has(unit)).map(async unit => {
      const result = batch.length === 1 ? r : await show([unit]);
      byUnit.set(unit, {props: parseKV(result.output), error: result.error});
    }));
  }
  return byUnit;
}

async function inventory() {
  const scopes = [{scope: 'user', dir: os.homedir() + '/.config/systemd/user'}, {scope: 'system', dir: '/etc/systemd/system'}];
  const entries = (await Promise.all(scopes.map(async ({scope, dir}) => (await readdir(dir, {withFileTypes: true}).catch(() => []))
    .filter(f => f.isFile() && /^[A-Za-z0-9_.-]+\.service$/.test(f.name) && !settings.hiddenUnits.some(p => f.name.startsWith(p)))
    .map(f => ({scope, unit: f.name}))))).flat();
  const timers = {};
  const userUnits = entries.filter(e => e.scope === 'user').map(e => e.unit);
  const sysUnits = entries.filter(e => e.scope === 'system').map(e => e.unit);
  const [, , userShow, sysShow] = await Promise.all([
    ...['user', 'system'].map(async sc => {
      const r = await exec('systemctl', [...(sc === 'user' ? ['--user'] : []), 'list-timers', '--all', '--output=json', '--no-pager']);
      try { for (const t of JSON.parse(r.output || '[]')) timers[sc + ':' + t.unit] = t; } catch {}
    }),
    showUnits('user', userUnits),
    showUnits('system', sysUnits),
  ]);
  const timerState = {};
  await Promise.all(['user', 'system'].map(async sc => {
    const names = Object.keys(timers).filter(k => k.startsWith(sc + ':')).map(k => k.slice(sc.length + 1));
    if (!names.length) return;
    const r = await exec('systemctl', [...(sc === 'user' ? ['--user'] : []), 'show', ...names, '--property=Id', '--property=UnitFileState']);
    for (const block of (r.output || '').split(/\n{2,}/)) { const kv = parseKV(block); if (kv.Id) timerState[sc + ':' + kv.Id] = kv.UnitFileState; }
  }));
  const iso = v => { const e = Date.parse(v || ''); return Number.isFinite(e) ? new Date(e).toISOString() : null; };
  const services = entries.map(({scope, unit}) => {
    const {props: p, error} = (scope === 'user' ? userShow : sysShow).get(unit), id = scope + ':' + unit;
    const timer = (p.TriggeredBy || '').split(/\s+/).find(u => u.endsWith('.timer')), t = timer && timers[scope + ':' + timer];
    const bootTarget = p.Type === 'oneshot' && timer ? timer : unit, bootState = bootTarget === unit ? p.UnitFileState : timerState[scope + ':' + timer];
    return {id, unit, scope, ...(known[id] || {name: p.Description || unit, description: unit}), state: p.ActiveState || 'unknown', subState: p.SubState || 'unknown',
      pid: Number(p.MainPID) || null, memory: /^\d+$/.test(p.MemoryCurrent || '') ? Number(p.MemoryCurrent) : null,
      cpuSeconds: /^\d+$/.test(p.CPUUsageNSec || '') ? Number(p.CPUUsageNSec) / 1e9 : null, startedAt: iso(p.ActiveEnterTimestamp),
      bootTarget, bootEnabled: ['enabled', 'enabled-runtime'].includes(bootState), execProps: {ExecStart: p.ExecStart, WorkingDirectory: p.WorkingDirectory}, restart: p.Restart || 'no', type: p.Type || 'unknown', error,
      ...(p.Type === 'oneshot' ? {job: {timer: timer || null, next: t?.next ? new Date(t.next / 1000).toISOString() : null, lastStart: iso(p.ExecMainStartTimestamp), lastExit: iso(p.ExecMainExitTimestamp), result: p.Result || null, exitStatus: Number(p.ExecMainStatus) || 0}} : {})};
  });
  if (!services.some(s => s.id === 'user:homebase.service')) services.push({id: 'user:homebase.service', unit: 'homebase.service', scope: 'user', ...known['user:homebase.service'], state: 'active', subState: 'running', pid: process.pid, memory: process.memoryUsage().rss, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(), bootEnabled: false, restart: 'no', type: 'simple', manual: true});
  await Promise.all(services.map(async s => { const m = s.execProps && await missingPaths(s.execProps); delete s.execProps; if (m) s.missing = m; }));
  await Promise.all([
    ...services.filter(s => s.probe === 'tcp' && s.state === 'active').map(async s => { s.responding = await tcpOpen(s.port); }),
    ...services.filter(s => s.url && s.state === 'active').map(async s => { try { const r = await fetch(s.url, {signal: AbortSignal.timeout(2000), redirect: 'manual'}); s.endpointStatus = r.status; s.responding = r.status < 500; await r.body?.cancel(); } catch { s.responding = false; } }),
  ]);
  const order = Object.keys(known);
  return services.sort((a, b) => (order.includes(a.id) ? order.indexOf(a.id) : 99) - (order.includes(b.id) ? order.indexOf(b.id) : 99)).filter(s => s.scope === 'user' || s.type !== 'oneshot');
}

export async function getPowerState(force = false) {
  if (!force && cached && Date.now() - lastRead < 15000) return cached;
  if (!force && inflight) return inflight;
  const run = (async () => {
    const [services, configText, timer, enabled, journal, helper, hooks, control, manageMarker] = await Promise.all([
      inventory(), readFile('/etc/homebase/power.json', 'utf8').catch(() => null),
      exec('systemctl', ['show', 'server-night-sleep.timer', '--property=ActiveState', '--property=NextElapseUSecRealtime', '--property=LastTriggerUSec', '--property=TimersCalendar']),
      exec('systemctl', ['is-enabled', 'server-night-sleep.timer']),
      exec('journalctl', ['-u', 'server-night-sleep.service', '-n', '100', '--no-pager', '-o', 'cat']),
      access(settings.powerHelper).then(() => true).catch(() => false),
      Promise.all(['/usr/local/sbin/server-smart-sleep', '/usr/local/sbin/server-night-sleep'].map(p => readFile(p, 'utf8').then(s => s.includes('# HOMEBASE POWER INTEGRATION')).catch(() => false))).then(v => v.every(Boolean)),
      sudoAllows(settings.powerHelper + ' service'),
      helperSupportsManage(),
    ]);
    const serviceManage = control && manageMarker, retired = await listAllRetired({serviceManage});
    const props = parseKV(timer.output);
    let config, configError;
    try { config = configText ? JSON.parse(configText) : null; } catch { configError = 'Saved sleep settings could not be read. Repair the configuration before saving.'; }
    config ||= {enabled: enabled.output === 'enabled', sleepTime: props.TimersCalendar?.match(/\b(\d\d:\d\d):\d\d\b/)?.[1] || '00:30', wakeTime: '05:00', blockSsh: true, blockTmux: true, services: {}};
    const lines = journal.output.split('\n'), start = lines.findLastIndex(l => l.includes('=== NIGHT SLEEP CONTROLLER ===')), last = start >= 0 ? lines.slice(start) : [];
    cached = {setupCommand: settings.setupCommand, installed: helper && hooks && !!configText && !configError, serviceControl: control, serviceManage, retired, config, configError, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      timerState: props.ActiveState || 'unknown', nextAttempt: props.NextElapseUSecRealtime || null, lastAttempt: props.LastTriggerUSec || null,
      lastOutcome: last.some(l => l.includes('Skipping nightly suspend')) ? 'Skipped — server was busy' : last.some(l => l.includes('Server resumed')) ? 'Resumed' : last.some(l => l.includes('Suspending server')) ? 'Suspend requested' : 'No recent result',
      lastReasons: [...new Set(last.filter(l => /^ - /.test(l)).map(l => l.slice(3)))],
      services: services.map(s => ({...s, preventSleep: config.services?.[s.id] === true, blockingNow: config.services?.[s.id] === true && ['active', 'activating', 'reloading', 'deactivating'].includes(s.state), manageable: !manageRefusal(s, {serviceManage})})), error: timer.error};
    lastRead = Date.now();
    return cached;
  })();
  if (force) return run;
  inflight = run.finally(() => { inflight = null; });
  return inflight;
}

export async function savePowerSettings(config) {
  const state = await getPowerState(true);
  if (!state.installed) throw Error('Administrator setup is required before sleep settings can be saved.');
  if (!config || typeof config !== 'object' || !config.services || Array.isArray(config.services)) throw Error('Invalid sleep settings');
  const valid = new Set(state.services.filter(s => !s.manual).map(s => s.id));
  for (const id of Object.keys(config.services)) if (!valid.has(id) && !(config.services[id] === false && id in state.config.services)) throw Error('Unknown hosted service: ' + id);
  const result = await exec('sudo', ['-n', settings.powerHelper, 'apply'], JSON.stringify(config));
  if (!result.ok) throw Error(result.error || 'Unable to apply sleep settings');
  lastRead = 0;
  return getPowerState(true);
}
