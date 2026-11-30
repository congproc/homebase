import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {config} from './config.mjs';
import {TapoClient} from './tapo.mjs';
import {serverCost} from './tariff.mjs';

const {tapo, tariff, householdKwh} = config.energy, client = tapo ? new TapoClient(tapo) : null;
const RETRY_AFTER = 30000, INFO_EVERY = 60000, HISTORY_EVERY = 60000, DAY = 86400, STEP = 300, MONTH_DAYS = 30, PREDICT_DAYS = 7;
const LOG_FILE = path.join(os.homedir(), '.local/state/homebase/energy-log.json'), BEAT = 60000, MAX_BEAT_GAP = 150000, KEEP_DAYS = 400;

let live = null, failedAt = 0, lastError = '', info = null, infoAt = 0, history = null, historyAt = 0, estimate = null;
let log = {version: 1, started: null, days: {}}, lastBeat = 0, logLoaded = false;

const decode = b64 => { try { return Buffer.from(b64 || '', 'base64').toString('utf8'); } catch { return ''; } };
const pad = n => String(n).padStart(2, '0');
const localDate = (t, diff) => { const d = new Date((t + diff * 60) * 1000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const dayOf = (ms, diff) => localDate(Math.floor(ms / 1000), diff);
const tzMinutes = () => info?.timeDiff ?? -new Date().getTimezoneOffset();

export const deviceInfo = raw => ({
  name: decode(raw.nickname) || null, model: raw.model || null, firmware: raw.fw_ver || null, hardware: raw.hw_ver || null,
  on: raw.device_on !== false, onFor: Number.isFinite(raw.on_time) ? raw.on_time : null,
  signal: Number.isFinite(raw.signal_level) ? raw.signal_level : null, rssi: Number.isFinite(raw.rssi) ? raw.rssi : null,
  overheated: raw.overheated === true || (raw.overheat_status && raw.overheat_status !== 'normal') || false,
  protection: [raw.power_protection_status, raw.overcurrent_status].filter(s => s && s !== 'normal'),
  timeDiff: Number.isFinite(raw.time_diff) ? raw.time_diff : null, region: raw.region || null,
});
export const usage = raw => ({
  watts: Number.isFinite(raw.current_power) ? Math.round(raw.current_power / 100) / 10 : null,
  today: raw.today_energy ?? null, month: raw.month_energy ?? null, todayRuntime: raw.today_runtime ?? null, monthRuntime: raw.month_runtime ?? null,
});
const base = () => {
  const lead = estimate && (estimate.basis === 'predicted' ? estimate.predicted : estimate.alwaysOn);
  return {configured: !!client, host: tapo?.host || null, pricePerKwh: estimate?.perKwh ?? null, currency: tariff?.currency || '', monthlyCost: lead?.cost ?? null, costBasis: estimate?.basis ?? null};
};

export async function readEnergy() {
  if (!client) return {configured: false};
  const now = Date.now();
  if (live && now - live.at < 4000) return {...base(), available: true, ...live, device: info};
  if (failedAt && now - failedAt < RETRY_AFTER) return {...base(), available: false, error: lastError, device: info};
  try {
    const reading = usage(await client.request('get_energy_usage'));
    if (now - infoAt > INFO_EVERY) { info = deviceInfo(await client.request('get_device_info')); infoAt = now; }
    live = {...reading, at: now}; failedAt = 0; lastError = '';
    return {...base(), available: true, ...live, device: info};
  } catch (e) { failedAt = now; lastError = e.message; return {...base(), available: false, error: e.message, device: info}; }
}

export function plugCalendar(t, diff) {
  const off = diff * 60, d = new Date((t + off) * 1000), y = d.getUTCFullYear(), m = d.getUTCMonth();
  return {day: Date.UTC(y, m, d.getUTCDate()) / 1000 - off, quarter: Date.UTC(y, m - (m % 3), 1) / 1000 - off, year: Date.UTC(y, 0, 1) / 1000 - off};
}
export const samples = reply => (reply.data || []).map((v, i) => ({at: (reply.start_timestamp + i * STEP) * 1000, watts: v >= 0 ? v : null}));
export function lastDays(quarters, today, diff, days = 30) {
  const byDate = new Map();
  for (const q of quarters) (q.data || []).forEach((wh, i) => byDate.set(localDate(q.start_timestamp + i * DAY + 3600, diff), Math.max(0, wh)));
  return Array.from({length: days}, (_, i) => { const date = localDate(today - (days - 1 - i) * DAY + 3600, diff); return {date, wh: byDate.get(date) ?? 0}; });
}

async function readHistory() {
  const now = Math.floor(Date.now() / 1000), diff = (await client.request('get_device_time')).time_diff ?? info?.timeDiff ?? 0, cal = plugCalendar(now, diff), end = Math.floor(now / STEP) * STEP;
  const older = await client.request('get_power_data', {start_timestamp: end - DAY, end_timestamp: end - DAY / 2, interval: 5});
  const newer = await client.request('get_power_data', {start_timestamp: end - DAY / 2, end_timestamp: end, interval: 5});
  const hourly = await client.request('get_energy_data', {start_timestamp: cal.day, end_timestamp: cal.day + DAY, interval: 60});
  const quarters = [await client.request('get_energy_data', {start_timestamp: cal.quarter, end_timestamp: now, interval: 1440})];
  if (now - 29 * DAY < cal.quarter) quarters.unshift(await client.request('get_energy_data', {start_timestamp: plugCalendar(cal.quarter - DAY, diff).quarter, end_timestamp: cal.quarter - 1, interval: 1440}));
  const monthly = await client.request('get_energy_data', {start_timestamp: cal.year, end_timestamp: now, interval: 43200});
  const d = new Date((now + diff * 60) * 1000), power = [...samples(older), ...samples(newer)].filter(s => s.at <= Date.now()), known = power.filter(s => s.watts != null);
  return {
    power, average: known.length ? Math.round(known.reduce((a, s) => a + s.watts, 0) / known.length * 10) / 10 : null, covered: known.length * STEP,
    hours: (hourly.data || []).slice(0, 24).map((wh, h) => ({hour: h, wh: Math.max(0, wh)})), currentHour: Math.floor((now - cal.day) / 3600),
    days: lastDays(quarters, cal.day, diff), months: (monthly.data || []).slice(0, d.getUTCMonth() + 1).map((wh, i) => ({month: `${d.getUTCFullYear()}-${pad(i + 1)}`, wh: Math.max(0, wh)})),
    timeDiff: diff, region: info?.region || null,
  };
}
async function refreshHistory(maxAge) {
  if (history && Date.now() - historyAt <= maxAge) return null;
  try { history = await readHistory(); historyAt = Date.now(); analyse(); return null; } catch (e) { return e.message; }
}
export async function getEnergy() {
  if (!client) return {configured: false};
  const current = await readEnergy(), historyError = current.available ? await refreshHistory(HISTORY_EVERY) : null;
  analyse();
  return {...current, ...base(), history, estimate, ...(historyError ? {historyError} : {})};
}

export function beat(state, now, previous, watts, diff) {
  state.started ??= now;
  if (!previous || now - previous > MAX_BEAT_GAP || now <= previous) return state;
  const s = (now - previous) / 1000, day = (state.days[dayOf(now, diff)] ??= {awake: 0, measured: 0, wattSeconds: 0});
  day.awake += s; if (watts != null) { day.measured += s; day.wattSeconds += watts * s; }
  return state;
}
async function heartbeat() {
  if (!logLoaded) { try { const v = JSON.parse(await readFile(LOG_FILE, 'utf8')); if (v?.version === 1 && v.days) log = v; } catch {} logLoaded = true; }
  const reading = await readEnergy(), now = Date.now();
  beat(log, now, lastBeat, reading.available ? reading.watts : null, tzMinutes()); lastBeat = now;
  for (const k of Object.keys(log.days).sort().slice(0, Math.max(0, Object.keys(log.days).length - KEEP_DAYS))) delete log.days[k];
  await mkdir(path.dirname(LOG_FILE), {recursive: true, mode: 0o700}).then(() => writeFile(LOG_FILE + '.tmp', JSON.stringify(log), {mode: 0o600})).then(() => rename(LOG_FILE + '.tmp', LOG_FILE)).catch(e => console.error('Homebase: could not save energy log:', e.message));
  if (reading.available) await refreshHistory(600000);
  analyse();
}
export function startEnergyLog() { if (client) { heartbeat().catch(() => {}); setInterval(() => { heartbeat().catch(() => {}); }, BEAT).unref(); } }

export function splitSamples(power) {
  const known = power.map(p => p.watts).filter(w => w != null);
  if (!known.length) return {threshold: null, awake: null, asleep: null};
  const threshold = Math.max(5, 0.3 * Math.max(...known)), avg = l => l.length ? l.reduce((a, b) => a + b, 0) / l.length : null;
  return {threshold, awake: avg(known.filter(w => w >= threshold)), asleep: avg(known.filter(w => w < threshold))};
}
export function completeDays(state, today, plugDays = []) {
  if (!state.started) return [];
  const first = dayOf(state.started, tzMinutes()), plug = new Map(plugDays.map(d => [d.date, d.wh]));
  return Object.entries(state.days).filter(([d]) => d > first && d < today).sort(([a], [b]) => a.localeCompare(b))
    .map(([date, d]) => ({date, awakeHours: d.awake / 3600, awakeWatts: d.measured > 600 ? d.wattSeconds / d.measured : null, wh: plug.get(date) ?? null}));
}
const priced = kwh => { const c = serverCost(kwh, householdKwh, tariff); return {kwhMonth: kwh, cost: c.cost, perKwh: c.perKwh, perDay: c.cost / MONTH_DAYS, tiers: c.tiers, household: c.household}; };

export function analyse() {
  if (!client || !tariff) return (estimate = null);
  const diff = tzMinutes(), today = dayOf(Date.now(), diff), split = splitSamples(history?.power || []);
  const recent = Object.entries(log.days).filter(([d]) => d >= localDate(Math.floor(Date.now() / 1000) - PREDICT_DAYS * DAY, diff));
  const measured = recent.reduce((a, [, d]) => a + d.measured, 0), ws = recent.reduce((a, [, d]) => a + d.wattSeconds, 0);
  const awakeW = measured >= 3600 ? ws / measured : split.awake ?? live?.watts ?? null;
  if (awakeW == null) return (estimate = null);
  const alwaysOn = priced(awakeW * 24 * MONTH_DAYS / 1000), days = completeDays(log, today, history?.days).slice(-PREDICT_DAYS);
  let predicted = null;
  if (days.length) {
    const avgWh = days.map(d => d.wh > 0 ? d.wh : d.awakeHours * (d.awakeWatts ?? awakeW) + (24 - d.awakeHours) * (split.asleep ?? 0)).reduce((a, b) => a + b, 0) / days.length;
    predicted = {...priced(avgWh * MONTH_DAYS / 1000), days: days.length, needed: PREDICT_DAYS, ready: days.length >= PREDICT_DAYS, hoursOn: days.reduce((a, d) => a + d.awakeHours, 0) / days.length, dailyWh: avgWh};
  }
  const loggedToday = log.days[today];
  return (estimate = {
    tariff: {name: tariff.name, effective: tariff.effective, vat: tariff.vat, currency: tariff.currency, tiers: tariff.tiers, id: tariff.id},
    householdKwh, awakeW, asleepW: split.asleep, source: measured >= 3600 ? 'log' : split.awake != null ? 'plug' : 'live',
    alwaysOn, predicted, basis: predicted?.ready ? 'predicted' : 'always-on', perKwh: (predicted?.ready ? predicted : alwaysOn).perKwh,
    log: {started: log.started, today: loggedToday ? {awakeHours: loggedToday.awake / 3600} : null, days: completeDays(log, today, history?.days).slice(-14)},
  });
}
