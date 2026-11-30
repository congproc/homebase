import {execFile} from 'node:child_process';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {config} from './config.mjs';
import {readEnergy} from './energy.mjs';
import {recentNvidia} from './gpu.mjs';
import {sudoAllows} from './sudo.mjs';

const exec = (bin, args, timeout = 15000) => new Promise(res => execFile(bin, args, {timeout, maxBuffer: 1048576}, (e, out, err) => res({ok: !e, output: out.trim(), error: e ? (e.code === 'ENOENT' ? 'Not installed' : err.trim() || e.message) : undefined})));
export const PROFILES = ['eco', 'balanced', 'performance'], MODES = ['off', 'auto', ...PROFILES];
export const DEFAULTS = Object.freeze({mode: 'off', idleProfile: 'eco', cpuBusy: 60, gpuBusy: 25, ollamaBoost: true, calmMinutes: 3});

const SETTINGS_FILE = path.join(path.dirname(config.configPath.replace(/^~/, os.homedir())), 'power-profile.json');
const STATS_FILE = path.join(os.homedir(), '.local/state/homebase/power-profile-stats.json');
const TICK = 10000, WATTS_EVERY = 30000, CONTROL_TTL = 60000, MAX_SWITCHES = 30;

export function parseSettings(value) {
  const v = value && typeof value === 'object' ? value : {};
  const num = (x, lo, hi, d) => Number.isFinite(Number(x)) && x !== null && x !== '' ? Math.min(hi, Math.max(lo, Math.round(Number(x)))) : d;
  return {
    mode: MODES.includes(v.mode) ? v.mode : DEFAULTS.mode, idleProfile: ['eco', 'balanced'].includes(v.idleProfile) ? v.idleProfile : DEFAULTS.idleProfile,
    cpuBusy: num(v.cpuBusy, 20, 95, DEFAULTS.cpuBusy), gpuBusy: num(v.gpuBusy, 5, 95, DEFAULTS.gpuBusy),
    ollamaBoost: typeof v.ollamaBoost === 'boolean' ? v.ollamaBoost : DEFAULTS.ollamaBoost, calmMinutes: num(v.calmMinutes, 1, 30, DEFAULTS.calmMinutes),
  };
}
export function busyReasons({cpu, gpu, models}, s) {
  const r = [];
  if (cpu >= s.cpuBusy) r.push(`CPU ${Math.round(cpu)}%`);
  if (gpu != null && gpu >= s.gpuBusy) r.push(`GPU ${Math.round(gpu)}%`);
  if (s.ollamaBoost && models > 0) r.push(`${models} Ollama model${models === 1 ? '' : 's'} loaded`);
  return r;
}
export function autoTarget({reasons, current, lastBusyAt, now, settings}) {
  if (reasons.length) return {profile: 'performance', reason: `Busy: ${reasons.join(', ')}`};
  if (current === 'performance' && lastBusyAt && now - lastBusyAt < settings.calmMinutes * 60000) return {profile: 'performance', reason: 'Cooling down before saving power again'};
  return {profile: settings.idleProfile, reason: 'Idle'};
}

let settings = {...DEFAULTS}, loaded = false, current = null, since = null, reason = '', lastBusyAt = 0, applying = false, lastError = '';
let switches = [], window_ = [], prevCpu = null, lastWattsAt = 0, lastStatAt = 0, statsSavedAt = 0, lastWatts = null, ticking = null;
let stats = {version: 1, months: {}}, nvidiaCheck = {at: 0, present: false};
let ppdCache = {at: 0, value: null}, sysCache = {at: 0, value: null}, profileInflight = null;

async function loadAll() {
  if (loaded) return; loaded = true;
  try { settings = parseSettings(JSON.parse(await readFile(SETTINGS_FILE, 'utf8'))); } catch {}
  try { const v = JSON.parse(await readFile(STATS_FILE, 'utf8')); if (v?.version === 1 && v.months) stats = v; } catch {}
}
async function saveJson(file, data) { await mkdir(path.dirname(file), {recursive: true, mode: 0o700}); await writeFile(file + '.tmp', JSON.stringify(data, null, 1), {mode: 0o600}); await rename(file + '.tmp', file); }
const hasControl = () => sudoAllows(`${config.powerHelper} profile`, CONTROL_TTL);

async function apply(profile, why) {
  if (applying || profile === current) return;
  if (!(await hasControl())) { lastError = 'Needs the updated admin setup'; return; }
  applying = true;
  try {
    const r = await exec('sudo', ['-n', config.powerHelper, 'profile', profile], 30000);
    if (!r.ok) throw Error(r.error || `Could not switch to ${profile}`);
    let detail = {}; try { detail = JSON.parse(r.output); } catch {}
    current = profile; since = Date.now(); reason = why; lastError = detail.skipped?.length ? `Not applied: ${detail.skipped.join('; ')}` : '';
    switches = [{at: since, profile, reason: why}, ...switches].slice(0, MAX_SWITCHES);
    ppdCache.at = 0; sysCache.at = 0;
  } catch (e) { lastError = e.message; } finally { applying = false; }
}

async function cpuPercent() {
  const v = (await readFile('/proc/stat', 'utf8').catch(() => '')).split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
  if (v.length < 4) return 0;
  const idle = v[3] + (v[4] || 0), total = v.reduce((a, b) => a + b, 0), prev = prevCpu; prevCpu = {idle, total};
  return prev && total > prev.total ? Math.max(0, Math.min(100, (1 - (idle - prev.idle) / (total - prev.total)) * 100)) : 0;
}
const parseNum = s => { const n = parseFloat(s); return Number.isFinite(n) ? n : null; };
export const parseSmi = out => out.split('\n').filter(Boolean).map(l => {
  const [i, name, u, d, lim, min, def, pstate] = l.split(',').map(x => x.trim());
  return {index: Number(i), name, utilization: parseNum(u), draw: parseNum(d), limit: parseNum(lim), min: parseNum(min), default: parseNum(def), pstate};
}).filter(g => Number.isInteger(g.index));

async function readNvidia() {
  const s = recentNvidia(15000);
  if (s && s.every(g => g.smiIndex != null)) {
    return s.map((g, idx) => ({index: g.smiIndex ?? idx, name: g.name, utilization: g.utilization, draw: g.power, limit: g.powerLimit, min: g.powerMin, default: g.powerDefault, pstate: g.pstate}));
  }
  if (Date.now() - nvidiaCheck.at > 60000) nvidiaCheck = {at: Date.now(), present: await readFile('/proc/driver/nvidia/version', 'utf8').then(() => true, () => false)};
  if (!nvidiaCheck.present) return [];
  const r = await exec('nvidia-smi', ['--query-gpu=index,name,utilization.gpu,power.draw,power.limit,power.min_limit,power.default_limit,pstate', '--format=csv,noheader,nounits'], 5000);
  return r.ok ? parseSmi(r.output) : [];
}
const nvidiaUtil = async () => { const s = recentNvidia(TICK); return s ? s.map(g => ({utilization: g.utilization})) : readNvidia(); };
const ollamaModels = async () => { try { const r = await fetch('http://127.0.0.1:11434/api/ps', {signal: AbortSignal.timeout(2000)}); return r.ok ? ((await r.json()).models || []).length : 0; } catch { return 0; } };
const monthKey = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };

export function account(state, profile, seconds, watts, now) {
  if (!profile || !(seconds > 0) || seconds > 120) return state;
  const p = ((state.months[monthKey(now)] ??= {})[profile] ??= {seconds: 0, measuredSeconds: 0, wattSeconds: 0});
  p.seconds += seconds; if (watts != null) { p.measuredSeconds += seconds; p.wattSeconds += watts * seconds; }
  for (const k of Object.keys(state.months).sort().slice(0, -3)) delete state.months[k];
  return state;
}

const tick = () => (ticking ??= step().finally(() => { ticking = null; }));
async function step() {
  await loadAll(); const now = Date.now();
  if (current) {
    if (now - lastWattsAt >= WATTS_EVERY) { lastWattsAt = now; const e = await readEnergy().catch(() => null); lastWatts = e?.available ? e.watts : null; }
    account(stats, current, lastStatAt ? (now - lastStatAt) / 1000 : 0, lastWatts, now);
    if (now - statsSavedAt > 300000) { statsSavedAt = now; saveJson(STATS_FILE, stats).catch(() => {}); }
  }
  lastStatAt = now;
  if (settings.mode === 'off') return;
  if (settings.mode !== 'auto') return apply(settings.mode, 'Fixed profile');
  const [cpu, gpus, models] = await Promise.all([cpuPercent(), nvidiaUtil(), settings.ollamaBoost ? ollamaModels() : 0]);
  const gpu = gpus.length ? Math.max(...gpus.map(g => g.utilization ?? 0)) : null;
  window_.push({at: now, cpu, gpu, models}); window_ = window_.filter(s => now - s.at <= 35000);
  const avg = window_.reduce((a, s) => a + s.cpu, 0) / window_.length, reasons = busyReasons({cpu: avg, gpu, models}, settings), at = Date.now();
  if (reasons.length) lastBusyAt = at;
  const target = autoTarget({reasons, current, lastBusyAt, now: at, settings});
  if (target.profile !== current) await apply(target.profile, target.reason);
  else if (target.reason !== reason && current === target.profile) reason = target.reason;
}
export function startPowerProfiles() { const run = () => tick().catch(e => { lastError = e.message; }); run(); setInterval(run, TICK).unref(); }

const readText = p => readFile(p, 'utf8').then(s => s.trim()).catch(() => null);
const uwToW = v => (v && /^\d+$/.test(v) ? Math.round(Number(v) / 1e6) : null);
async function readPpd() {
  const now = Date.now();
  if (ppdCache.at && now - ppdCache.at < 15000) return ppdCache.value;
  const val = await exec('powerprofilesctl', ['get'], 5000).then(r => (r.ok ? r.output : null));
  ppdCache = {at: Date.now(), value: val};
  return val;
}
async function systemState() {
  const now = Date.now();
  if (sysCache.value && now - sysCache.at < 5000) return sysCache.value;
  const rapl = '/sys/class/powercap/intel-rapl:0', names = await Promise.all([0, 1, 2].map(i => readText(`${rapl}/constraint_${i}_name`)));
  const lim = async n => { const i = names.indexOf(n); return i < 0 ? null : uwToW(await readText(`${rapl}/constraint_${i}_power_limit_uw`)); };
  const [ppd, epp, governor, cpuLimit, cpuBurst, gpus] = await Promise.all([readPpd(), readText('/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference'), readText('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor'), lim('long_term'), lim('short_term'), readNvidia()]);
  const value = {ppd, epp, governor, cpuLimit, cpuBurst, gpus};
  sysCache = {at: Date.now(), value};
  return value;
}
export const report = (state, now = Date.now()) => Object.keys(state.months).sort().reverse().filter(k => k <= monthKey(now)).slice(0, 2).map(k => ({
  month: k, profiles: Object.fromEntries(Object.entries(state.months[k]).map(([p, v]) => [p, {hours: v.seconds / 3600, measuredHours: v.measuredSeconds / 3600, avgWatts: v.measuredSeconds > 600 ? v.wattSeconds / v.measuredSeconds : null}])),
}));
export async function getPowerProfile() {
  if (profileInflight) return profileInflight;
  profileInflight = (async () => {
    await loadAll();
    const [system, ok, energy] = await Promise.all([systemState(), hasControl(), readEnergy().catch(() => null)]), latest = window_.at(-1);
    return {settings, defaults: DEFAULTS, profiles: PROFILES, current, since, reason, error: lastError || null, switches, control: ok, setupCommand: config.setupCommand, system, report: report(stats),
      watts: energy?.available ? energy.watts : null, pricePerKwh: energy?.pricePerKwh ?? null, currency: energy?.currency || '',
      signals: latest ? {cpu: window_.reduce((a, s) => a + s.cpu, 0) / window_.length, gpu: latest.gpu, models: latest.models, at: latest.at} : null};
  })().finally(() => { profileInflight = null; });
  return profileInflight;
}
export async function savePowerProfile(input) {
  await loadAll(); if (!input || typeof input !== 'object') throw Error('Invalid settings');
  const next = parseSettings({...settings, ...input});
  if (next.mode !== 'off' && !(await hasControl())) throw Error('Power profiles need the updated admin setup. Run: ' + config.setupCommand);
  settings = next; await saveJson(SETTINGS_FILE, settings);
  sysCache.at = 0; ppdCache.at = 0;
  if (settings.mode === 'off') { current = null; reason = ''; } else if (settings.mode === 'auto') { window_ = []; await tick(); } else await apply(settings.mode, 'Fixed profile');
  return getPowerProfile();
}
