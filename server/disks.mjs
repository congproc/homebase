import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile, readdir, statfs} from 'node:fs/promises';
import {join} from 'node:path';
import {sudoAllows} from './sudo.mjs';

const exec = promisify(execFile), HELPER = '/usr/local/sbin/homebase-power';
export const MAX_POWER_ON_HOURS = 150000;
const HISTORY_MS = 900000, GAP_MS = 30000, SMART_EVERY = 600000, SMART_RETRY = 60000, TOPO_EVERY = 60000, SECTOR = 512;
const LSBLK_COLS = 'NAME,PATH,TYPE,SIZE,MODEL,SERIAL,VENDOR,REV,ROTA,TRAN,RM,STATE,FSTYPE,LABEL,MOUNTPOINTS,FSUSED,FSSIZE,FSAVAIL';
const PHYSICAL = /^(sd[a-z]+|nvme\d+n\d+|vd[a-z]+|hd[a-z]|xvd[a-z]+|mmcblk\d+)$/;

const num = v => { if (v == null || v === '') return null; const n = Number(String(v).trim()); return Number.isFinite(n) ? n : null; };
const text = p => readFile(p, 'utf8').then(s => s.trim(), () => null);
const limit = v => { const n = num(v); return n != null && n > 0 && n < 200000 ? n / 1000 : null; };
const clean = s => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : s) || null;
const KIND = d => d.transport === 'usb' || d.removable ? 'Removable' : d.transport === 'nvme' ? 'NVMe SSD' : d.rotational ? 'HDD' : d.name.startsWith('mmcblk') ? 'eMMC / SD' : /^(vd|xvd)/.test(d.name) ? 'Virtual disk' : 'SSD';
const mountedPaths = raw => new Set(raw.trimEnd().split('\n').map(line => line.split(' ', 5)[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))));

export function parseDiskstats(raw) {
  const out = {};
  for (const line of raw.split('\n')) { const f = line.trim().split(/\s+/); if (f.length >= 14) out[f[2]] = {readOps: Number(f[3]), read: Number(f[5]) * SECTOR, writeOps: Number(f[7]), written: Number(f[9]) * SECTOR, busyMs: Number(f[12])}; }
  return out;
}
export function volumesOf(dev) {
  const out = [];
  const walk = (node, depth) => {
    for (const c of node.children || []) {
      const total = num(c.fssize), used = num(c.fsused);
      out.push({name: c.name, path: c.path, type: c.type, depth, fstype: c.fstype || null, label: c.label || null, size: num(c.size) || 0, mounts: (c.mountpoints || []).filter(Boolean),
        ...(total ? {used: used ?? 0, total, available: num(c.fsavail) ?? 0, percent: Math.round(((used ?? 0) / total) * 100)} : {})});
      walk(c, depth + 1);
    }
  };
  walk(dev, 0); return out;
}
export function ataBytesUnit(name = '') {
  const m = /_(\d+)?([KMGT])i?B$/i.exec(name);
  return m ? Number(m[1] || 1) * 1024 ** ({K: 1, M: 2, G: 3, T: 4}[m[2].toUpperCase()]) : SECTOR;
}
export function smartView(s) {
  if (!s) return null;
  if (s.standby) return {state: 'standby'};
  if (s.error) return ['not-installed', 'needs-setup'].includes(s.error) ? {state: s.error} : {state: 'error', error: s.error};
  const attr = id => s.ata?.find(a => a.id === id), raw = id => { const v = attr(id)?.raw; return Number.isFinite(v) ? v : null; }, n = s.nvme || {};
  const wearAttr = [231, 202, 233, 177].map(attr).find(a => a && Number.isFinite(a.value) && a.value <= 100);
  const life = Number.isFinite(n.percentage_used) ? Math.max(0, 100 - n.percentage_used) : wearAttr ? wearAttr.value : null;
  const ataB = id => raw(id) != null ? raw(id) * ataBytesUnit(attr(id).name) : null;
  const poh = Number.isFinite(s.powerOnHours) ? s.powerOnHours : null, pohBogus = poh != null && poh > MAX_POWER_ON_HOURS;
  const failing = (s.ata || []).filter(a => a.failing).map(a => a.name), warnings = [];
  if (s.passed === false) warnings.push('SMART overall health check failed');
  if (n.critical_warning) warnings.push(`NVMe critical warning flags: 0x${Number(n.critical_warning).toString(16)}`);
  if (Number.isFinite(n.available_spare) && Number.isFinite(n.available_spare_threshold) && n.available_spare <= n.available_spare_threshold) warnings.push('Spare blocks at or below threshold');
  if (n.media_errors > 0) warnings.push(`${n.media_errors} media errors`);
  for (const [id, lbl] of [[5, 'reallocated sectors'], [197, 'pending sectors'], [198, 'uncorrectable sectors']]) if (raw(id) > 0) warnings.push(`${raw(id)} ${lbl}`);
  const a187 = attr(187);
  if (a187?.name === 'Reported_Uncorrect' || !a187?.name) { if (raw(187) > 0) warnings.push(`${raw(187)} reported uncorrectable errors`); }
  else if (Number.isFinite(a187.value) && a187.value < 100) warnings.push(`Drive reports uncorrectable errors (score ${a187.value}/100)`);
  if (failing.length) warnings.push(`Failing: ${failing.join(', ')}`);
  if (life != null && life <= 10) warnings.push(`${life}% rated life left`);
  return {
    state: 'ok', passed: s.passed ?? null, temperature: s.temperature ?? null, powerOnHours: pohBogus ? null : poh, powerOnRaw: pohBogus ? poh : null, powerCycles: s.powerCycles ?? null,
    life, written: Number.isFinite(n.data_units_written) ? n.data_units_written * 512000 : ataB(241), read: Number.isFinite(n.data_units_read) ? n.data_units_read * 512000 : ataB(242),
    unsafeShutdowns: n.unsafe_shutdowns ?? raw(192) ?? null, mediaErrors: n.media_errors ?? null, errorLog: n.num_err_log_entries ?? null,
    availableSpare: n.available_spare ?? null, reallocated: raw(5), pending: raw(197), uncorrectable: raw(198), crcErrors: raw(199),
    interfaceSpeed: s.interfaceSpeed ?? null, formFactor: s.formFactor ?? null, rotationRate: s.rotationRate ?? null, warnings,
    level: s.passed === false || failing.length || n.critical_warning ? 'critical' : warnings.length ? 'warn' : 'ok',
  };
}

export function createDiskReader({sys = '/sys', proc = '/proc', lsblk, smartRead} = {}) {
  const customLsblk = !!lsblk;
  const listBlock = lsblk || (async () => JSON.parse((await exec('lsblk', ['-J', '-b', '-o', LSBLK_COLS], {timeout: 6000, maxBuffer: 4194304})).stdout).blockdevices || []);
  let prev = null, topo = {at: -Infinity, diskKey: '', mountInfo: null, mounts: null, disks: null};
  const smartAllowed = () => sudoAllows(`${HELPER} smart`, SMART_EVERY);
  const readSmart = smartRead || (async name => {
    if (!(await smartAllowed())) return {error: 'needs-setup'};
    try { return JSON.parse((await exec('sudo', ['-n', HELPER, 'smart', name], {timeout: 40000})).stdout); } catch (e) { return {error: String(e.stderr || e.message).trim().slice(0, 200)}; }
  });
  const history = new Map(), smart = new Map(), smartBusy = new Set();

  /** Discovers static hwmon sensor paths and thresholds once per topology refresh. */
  async function discoverSensors(name) {
    const ctrl = name.match(/^(nvme\d+)n\d+$/)?.[1], bases = ctrl ? [join(sys, 'class/nvme', ctrl), join(sys, 'block', name, 'device')] : [join(sys, 'block', name, 'device'), join(sys, 'block', name, 'device/hwmon')];
    for (const base of bases) for (const d of (await readdir(base).catch(() => [])).filter(x => /^hwmon\d+$/.test(x))) {
      const dir = join(base, d), files = (await readdir(dir).catch(() => [])).filter(x => /^temp\d+_input$/.test(x)).sort();
      const entries = (await Promise.all(files.map(async f => {
        const id = f.replace('_input', ''), inputPath = join(dir, f);
        const [rawVal, lbl, maxRaw, critRaw] = await Promise.all([text(inputPath), text(join(dir, id + '_label')), text(join(dir, id + '_max')), text(join(dir, id + '_crit'))]);
        const v = num(rawVal); if (v == null || v <= -273000) return null;
        return {inputPath, label: lbl, max: limit(maxRaw), crit: limit(critRaw), initial: Math.round(v / 100) / 10};
      }))).filter(Boolean);
      if (entries.length) return entries.map((e, i) => ({...e, label: e.label || (i ? `Sensor ${i}` : 'Drive')}));
    }
    return [];
  }
  async function readSensors(descriptors) {
    if (!descriptors.length) return [];
    const vals = await Promise.all(descriptors.map(s => text(s.inputPath)));
    return descriptors.map((s, i) => {
      const v = num(vals[i]);
      if (v == null || v <= -273000) return null;
      return {label: s.label, value: Math.round(v / 100) / 10, max: s.max, crit: s.crit};
    }).filter(Boolean);
  }
  async function info(name, transport) {
    const ctrl = name.match(/^(nvme\d+)n\d+$/)?.[1];
    if (ctrl) {
      const base = join(sys, 'class/nvme', ctrl), [fw, speed, width] = await Promise.all([text(join(base, 'firmware_rev')), text(join(base, 'device/current_link_speed')), text(join(base, 'device/current_link_width'))]);
      return {firmware: clean(fw), link: speed && width ? `${speed.replace(/\s*PCIe$/, '')} ×${width}` : null};
    }
    const [rev, sched] = await Promise.all([text(join(sys, 'block', name, 'device/rev')), text(join(sys, 'block', name, 'queue/scheduler'))]);
    return {firmware: clean(rev), link: transport === 'usb' ? 'USB' : null, scheduler: sched?.match(/\[([^\]]+)\]/)?.[1] || null};
  }
  async function refreshVolumes(volumes, mountPaths, live) {
    return Promise.all(volumes.map(async volume => {
      const mounts = mountPaths ? volume.mounts.filter(m => mountPaths.has(m)) : volume.mounts;
      const mnt = mounts[0];
      let v = volume;
      if (mounts.length !== volume.mounts.length) {
        v = {...volume, mounts};
        if (!mnt) {
          const {used: _used, total: _total, available: _available, percent: _percent, ...unmounted} = v;
          return unmounted;
        }
      }
      if (!live || customLsblk || !mountPaths || !mnt || !v.total) return v;
      const fs = await statfs(mnt).catch(() => null);
      if (!fs || !fs.blocks) return v;
      const total = fs.blocks * fs.bsize, used = (fs.blocks - fs.bfree) * fs.bsize, available = fs.bavail * fs.bsize;
      return {...v, used, total, available, percent: Math.round((used / total) * 100)};
    }));
  }

  return async function readDisks(now = Date.now()) {
    const [rawStats, mountInfo] = await Promise.all([
      text(join(proc, 'diskstats')),
      readFile(join(proc, 'self/mountinfo'), 'utf8').catch(() => null),
    ]);
    const stats = parseDiskstats(rawStats || '');
    const diskKey = Object.keys(stats).filter(n => PHYSICAL.test(n)).sort().join(',');
    const freshTopo = topo.disks && now - topo.at < TOPO_EVERY && topo.diskKey === diskKey && topo.mountInfo === mountInfo;

    if (!freshTopo) {
      let devices; try { devices = await listBlock(); } catch (e) { return {available: false, error: e.code === 'ENOENT' ? 'lsblk not installed' : String(e.message), items: []}; }
      const disks = await Promise.all(devices.filter(d => d.type === 'disk' && PHYSICAL.test(d.name) && num(d.size) > 0).map(async d => {
        const transport = d.tran || (d.name.startsWith('nvme') ? 'nvme' : null);
        const base = {name: d.name, path: d.path || `/dev/${d.name}`, model: clean(d.model), vendor: /^ATA$/i.test(clean(d.vendor) || '') ? null : clean(d.vendor), serial: clean(d.serial), size: num(d.size) || 0, transport, rotational: d.rota === true || d.rota === '1', removable: d.rm === true || d.rm === '1', state: d.state || null};
        const [sensorDesc, extra] = await Promise.all([discoverSensors(d.name), info(d.name, transport)]);
        return {base, extra, sensorDesc, volumes: volumesOf(d)};
      }));
      topo = {at: now, diskKey, mountInfo, mounts: mountInfo === null ? null : mountedPaths(mountInfo), disks};
    }

    const old = prev && now - prev.at <= GAP_MS && now > prev.at ? prev : null;
    prev = {at: now, stats};
    const {disks, mounts} = topo;
    const items = await Promise.all(disks.map(async ({base, extra, sensorDesc, volumes}) => {
      const [sensors, liveVols] = await Promise.all([
        freshTopo ? readSensors(sensorDesc) : Promise.resolve(sensorDesc.map(({label, initial, max, crit}) => ({label, value: initial, max, crit}))),
        refreshVolumes(volumes, mounts, freshTopo),
      ]);
      const s = stats[base.name], o = old?.stats[base.name], dt = old ? (now - old.at) / 1000 : 0;
      const io = s && o && dt > 0 ? {read: Math.max(0, (s.read - o.read) / dt), write: Math.max(0, (s.written - o.written) / dt), readIops: Math.max(0, (s.readOps - o.readOps) / dt), writeIops: Math.max(0, (s.writeOps - o.writeOps) / dt), util: Math.min(100, Math.max(0, Math.round(((s.busyMs - o.busyMs) / (dt * 1000)) * 1000) / 10))} : {read: 0, write: 0, readIops: 0, writeIops: 0, util: 0};
      const smRec = smart.get(base.name);
      if (!smartBusy.has(base.name) && (!smRec || now - smRec.at >= (smRec.data?.error === 'needs-setup' ? SMART_RETRY : SMART_EVERY))) {
        smartBusy.add(base.name); readSmart(base.name).then(data => smart.set(base.name, {at: Date.now(), data}), () => {}).finally(() => smartBusy.delete(base.name));
      }
      const sm = smartView(smart.get(base.name)?.data), temperature = sensors[0]?.value ?? sm?.temperature ?? null;
      const h = (history.get(base.name) || []).filter(p => now - p.at <= HISTORY_MS); h.push({at: now, read: io.read, write: io.write, util: io.util, temperature}); history.set(base.name, h.slice(-180));
      const mounted = liveVols.filter(v => v.total && v.mounts.length);
      return {...base, kind: KIND(base), ...extra, temperature, sensors, tempWarn: sensors[0]?.max ?? null, tempCrit: sensors[0]?.crit ?? null, io, totals: s ? {read: s.read, written: s.written} : null, volumes: liveVols,
        usage: mounted.length ? {used: mounted.reduce((a, v) => a + v.used, 0), total: mounted.reduce((a, v) => a + v.total, 0)} : null, system: liveVols.some(v => v.mounts.includes('/')), smart: sm, smartAt: smart.get(base.name)?.at ?? null, history: h};
    }));
    items.sort((a, b) => Number(b.system) - Number(a.system) || a.name.localeCompare(b.name, undefined, {numeric: true}));
    for (const n of history.keys()) if (!items.some(i => i.name === n)) history.delete(n);
    return {available: true, items};
  };
}
export const readDisks = createDiskReader();
