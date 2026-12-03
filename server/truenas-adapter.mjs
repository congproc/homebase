// Restricted TrueNAS SCALE adapter mapping versioned TrueNAS telemetry into Homebase contracts.
import {createIntegration} from './integration.mjs';

const WARN_DISK_PCT = 85;
const CRIT_DISK_PCT = 95;
const HISTORY_WINDOW_MS = 900_000;
const HISTORY_MAX = 180;
const SERVICE_LABELS = Object.freeze({
  cifs: {name: 'SMB (Windows Shares)', description: 'TrueNAS SMB file sharing service'},
  nfs: {name: 'NFS', description: 'TrueNAS NFS file sharing service'},
  ssh: {name: 'SSH', description: 'Secure shell remote login'},
  smartd: {name: 'S.M.A.R.T.', description: 'Disk health monitoring daemon'},
  iscsitarget: {name: 'iSCSI', description: 'Block storage target service'},
  ftp: {name: 'FTP', description: 'File transfer service'},
  snmp: {name: 'SNMP', description: 'Network monitoring agent'},
  ups: {name: 'UPS', description: 'Uninterruptible power supply monitor'},
  rsync: {name: 'Rsync', description: 'File synchronization daemon'},
  lldp: {name: 'LLDP', description: 'Link Layer Discovery Protocol'},
});

function finiteNumber(value, fallback = null) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function parseTrueNasTime(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (value && typeof value === 'object' && typeof value.$date === 'number') return value.$date;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function lastValidRow(rows) {
  if (!Array.isArray(rows)) return null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length < 2) continue;
    if (row.slice(1).some(v => typeof v === 'number' && Number.isFinite(v))) return row;
  }
  return null;
}

export function extractCpuPercent(graphs, sysInfo) {
  const cpuGraph = Array.isArray(graphs) ? graphs.find(g => g?.name === 'cpu') : null;
  const legend = Array.isArray(cpuGraph?.legend) ? cpuGraph.legend.map(s => String(s).toLowerCase()) : [];
  const row = lastValidRow(cpuGraph?.data);
  if (row && legend.length === row.length) {
    const idleIdx = legend.findIndex(name => name === 'idle' || name.endsWith('.idle'));
    if (idleIdx > 0 && typeof row[idleIdx] === 'number' && Number.isFinite(row[idleIdx])) {
      return Math.round(clamp(100 - row[idleIdx], 0, 100) * 10) / 10;
    }
    let active = 0;
    let found = false;
    for (let i = 1; i < legend.length; i++) {
      const key = legend[i];
      if (key === 'time' || key === 'idle' || key.endsWith('.idle')) continue;
      if (typeof row[i] === 'number' && Number.isFinite(row[i])) {
        active += row[i];
        found = true;
      }
    }
    if (found) return Math.round(clamp(active, 0, 100) * 10) / 10;
  }
  const load1 = Array.isArray(sysInfo?.loadavg) ? finiteNumber(sysInfo.loadavg[0], 0) : 0;
  const cores = Math.max(1, finiteNumber(sysInfo?.cores, 1));
  return Math.round(clamp((load1 / cores) * 100, 0, 100) * 10) / 10;
}

export function extractMemory(graphs, sysInfo) {
  const total = Math.max(0, finiteNumber(sysInfo?.physmem, 0));
  if (total === 0) return {used: 0, total: 0, percent: 0};

  const memGraph = Array.isArray(graphs) ? graphs.find(g => g?.name === 'memory') : null;
  const legend = Array.isArray(memGraph?.legend) ? memGraph.legend.map(s => String(s).toLowerCase()) : [];
  const row = lastValidRow(memGraph?.data);
  if (row && legend.length === row.length) {
    const vals = {};
    for (let i = 1; i < legend.length; i++) {
      const val = finiteNumber(row[i], null);
      if (val !== null && val >= 0) vals[legend[i]] = val;
    }
    const rawSum = Object.values(vals).reduce((acc, v) => acc + v, 0);
    // TrueNAS netdata memory graphs may report MiB or KiB instead of bytes depending on version.
    let scale = 1;
    if (rawSum > 0 && rawSum < total / 100) {
      if (Math.abs(rawSum * 1024 * 1024 - total) < Math.abs(rawSum * 1024 - total)) scale = 1024 * 1024;
      else scale = 1024;
    }

    const pick = (...keys) => {
      for (const k of keys) {
        if (Object.hasOwn(vals, k)) return vals[k] * scale;
      }
      return null;
    };

    const available = pick('available', 'avail');
    if (available !== null) {
      const used = Math.round(clamp(total - available, 0, total));
      return {used, total, percent: Math.round((used / total) * 100)};
    }

    const free = pick('free') ?? 0;
    const cached = pick('cached', 'cache') ?? 0;
    const buffers = pick('buffers', 'buffer') ?? 0;
    const arc = pick('arc', 'zfs_arc', 'zfs_arc_size') ?? 0;
    const directUsed = pick('used', 'active', 'apps');
    if (free + cached + buffers + arc > 0) {
      const reclaimable = free + cached + buffers + arc;
      const used = Math.round(clamp(total - reclaimable, 0, total));
      return {used, total, percent: Math.round((used / total) * 100)};
    }
    if (directUsed !== null) {
      const used = Math.round(clamp(directUsed, 0, total));
      return {used, total, percent: Math.round((used / total) * 100)};
    }
  }
  return {used: 0, total, percent: 0};
}

export function extractNetworkRates(graphs) {
  const ifaceGraph = Array.isArray(graphs) ? graphs.find(g => g?.name === 'interface') : null;
  const legend = Array.isArray(ifaceGraph?.legend) ? ifaceGraph.legend.map(s => String(s).toLowerCase()) : [];
  const row = lastValidRow(ifaceGraph?.data);
  if (!row || legend.length !== row.length) return {download: 0, upload: 0};
  let rx = 0;
  let tx = 0;
  for (let i = 1; i < legend.length; i++) {
    const val = finiteNumber(row[i], 0);
    if (legend[i].includes('received') || legend[i].includes('rx')) rx += Math.abs(val);
    if (legend[i].includes('sent') || legend[i].includes('tx')) tx += Math.abs(val);
  }
  // Netdata interface reporting is in kilobits/s by default; convert roughly to bytes/s when small, clamp >= 0.
  return {download: Math.max(0, Math.round(rx * 125)), upload: Math.max(0, Math.round(tx * 125))};
}

function collectTopologyDisks(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectTopologyDisks(item, out);
    return out;
  }
  if (typeof node.disk === 'string' && node.disk) out.add(node.disk);
  if (Array.isArray(node.children)) collectTopologyDisks(node.children, out);
  return out;
}

export function normalizePools(rawPools) {
  if (!Array.isArray(rawPools)) return [];
  return rawPools
    .filter(p => p && typeof p === 'object' && typeof p.name === 'string' && p.name)
    .map(p => {
      const total = finiteNumber(p.size, 0);
      const allocated = finiteNumber(p.allocated, null);
      const free = finiteNumber(p.free, null);
      const used = allocated !== null ? allocated : (free !== null && total >= free ? total - free : 0);
      const actualFree = free !== null ? free : Math.max(0, total - used);
      const percent = total > 0 ? Math.round(clamp((used / total) * 100, 0, 100)) : 0;
      const status = typeof p.status === 'string' ? p.status.toUpperCase() : 'UNKNOWN';
      const healthy = typeof p.healthy === 'boolean' ? p.healthy : status === 'ONLINE';
      const disks = new Set();
      if (p.topology && typeof p.topology === 'object') {
        for (const group of Object.values(p.topology)) collectTopologyDisks(group, disks);
      }
      return {
        name: p.name,
        status,
        healthy,
        used: Math.max(0, Math.round(used)),
        total: Math.max(0, Math.round(total)),
        free: Math.max(0, Math.round(actualFree)),
        percent,
        scan: p.scan && typeof p.scan === 'object' ? {
          function: p.scan.function ?? null,
          state: p.scan.state ?? null,
          percentage: finiteNumber(p.scan.percentage, null),
          errors: finiteNumber(p.scan.errors, 0),
        } : null,
        disks: [...disks],
      };
    });
}

export function aggregatePoolDisk(pools) {
  const withSize = pools.filter(p => p.total > 0);
  if (!withSize.length) return null;
  const dataPools = withSize.filter(p => p.name !== 'boot-pool');
  const selected = dataPools.length ? dataPools : withSize;
  const used = selected.reduce((acc, p) => acc + p.used, 0);
  const total = selected.reduce((acc, p) => acc + p.total, 0);
  const percent = total > 0 ? Math.round(clamp((used / total) * 100, 0, 100)) : 0;
  return {used, total, percent, mount: '/'};
}

function normalizeTransport(disk) {
  const raw = String(disk?.bus || disk?.subsystem || '').toLowerCase();
  if (raw.includes('nvme')) return 'nvme';
  if (raw.includes('sata') || raw.includes('ata')) return 'sata';
  if (raw.includes('sas')) return 'sas';
  if (raw.includes('usb')) return 'usb';
  if (raw.includes('scsi')) return 'scsi';
  return raw || null;
}

export function normalizeDisks(rawDisks, pools, now) {
  if (!Array.isArray(rawDisks)) return {available: false, error: 'Disk list unavailable', items: []};
  const poolByName = new Map(pools.map(p => [p.name, p]));
  const diskToPool = new Map();
  for (const pool of pools) {
    for (const name of pool.disks) diskToPool.set(name, pool.name);
  }

  const items = rawDisks
    .filter(d => d && typeof d === 'object' && typeof d.name === 'string' && d.name)
    .map(d => {
      const poolName = (typeof d.pool === 'string' && d.pool) || diskToPool.get(d.name) || null;
      const pool = poolName ? poolByName.get(poolName) ?? null : null;
      const kindRaw = String(d.type || '').toUpperCase();
      const rotational = kindRaw === 'HDD' || (finiteNumber(d.rotationrate, 0) > 0);
      const kind = kindRaw === 'SSD' ? 'SSD' : kindRaw === 'HDD' ? 'HDD' : (rotational ? 'HDD' : 'Disk');
      const temp = finiteNumber(d.temperature, null);
      const smartLevel = pool && !pool.healthy ? 'warn' : 'ok';
      const warnings = pool && !pool.healthy ? [`Pool ${pool.name} is ${pool.status}`] : [];
      return {
        name: d.name,
        path: `/dev/${d.name}`,
        model: typeof d.model === 'string' && d.model.trim() ? d.model.trim() : null,
        vendor: null,
        serial: typeof d.serial === 'string' && d.serial.trim() ? d.serial.trim() : null,
        size: Math.max(0, finiteNumber(d.size, 0)),
        transport: normalizeTransport(d),
        rotational,
        removable: false,
        state: pool ? pool.status : 'available',
        kind,
        firmware: null,
        link: null,
        temperature: temp,
        sensors: temp !== null ? [{label: 'Drive', value: temp, max: 55, crit: 65}] : [],
        tempWarn: 55,
        tempCrit: 65,
        io: {read: 0, write: 0, readIops: 0, writeIops: 0, util: 0},
        totals: null,
        volumes: pool ? [{
          name: pool.name,
          path: `/mnt/${pool.name}`,
          type: 'zfs-pool',
          depth: 0,
          fstype: 'zfs',
          label: pool.status,
          size: pool.total,
          mounts: [pool.name === 'boot-pool' ? '/' : `/mnt/${pool.name}`],
          used: pool.used,
          total: pool.total,
          available: pool.free,
          percent: pool.percent,
        }] : [],
        usage: pool ? {used: pool.used, total: pool.total} : null,
        system: poolName === 'boot-pool',
        smart: {
          state: 'ok',
          passed: pool ? pool.healthy : true,
          temperature: temp,
          rotationRate: finiteNumber(d.rotationrate, null),
          warnings,
          level: smartLevel,
        },
        smartAt: now,
        history: [],
      };
    });
  return {available: true, items};
}

export function normalizeApps(rawApps) {
  if (!Array.isArray(rawApps)) return {available: false, error: 'TrueNAS Apps API unavailable', items: []};
  const items = rawApps
    .filter(a => a && typeof a === 'object' && typeof a.name === 'string' && a.name)
    .map(a => {
      const rawState = String(a.state || a.status || 'UNKNOWN').toLowerCase();
      const state = rawState === 'running' || rawState === 'active' ? 'running'
        : rawState === 'stopped' ? 'exited'
          : rawState === 'deploying' ? 'restarting'
            : rawState;
      const version = a.human_version || a.version || a.chart_metadata?.version || 'TrueNAS App';
      const ports = Array.isArray(a.active_workloads?.used_ports)
        ? a.active_workloads.used_ports.map(p => `${p.host_ports?.[0]?.host_port ?? ''}:${p.container_port ?? ''}`).filter(s => s !== ':').join(', ')
        : '';
      return {
        ID: String(a.id ?? a.name),
        Names: a.name,
        Image: String(version),
        State: state,
        Status: String(a.state || a.status || 'UNKNOWN'),
        ...(ports ? {Ports: ports} : {}),
      };
    });
  return {available: true, items};
}

export function normalizeServices(rawServices, allowControls) {
  if (!Array.isArray(rawServices)) return [];
  return rawServices
    .filter(s => s && typeof s === 'object' && typeof s.service === 'string' && s.service)
    .map(s => {
      const meta = SERVICE_LABELS[s.service] || {name: s.service.toUpperCase(), description: `TrueNAS ${s.service} service`};
      const running = String(s.state || '').toUpperCase() === 'RUNNING';
      const pid = Array.isArray(s.pids) && s.pids.length ? finiteNumber(s.pids[0], null) : null;
      return {
        id: `truenas:${s.service}`,
        unit: s.service,
        name: meta.name,
        description: meta.description,
        scope: 'system',
        state: running ? 'active' : 'inactive',
        subState: running ? 'running' : 'dead',
        pid,
        memory: null,
        cpuSeconds: null,
        startedAt: null,
        bootEnabled: Boolean(s.enable),
        restart: 'no',
        type: 'truenas',
        preventSleep: false,
        blockingNow: false,
        manual: !allowControls,
      };
    });
}

export function normalizeAlerts(rawAlerts, now) {
  if (!Array.isArray(rawAlerts)) return [];
  return rawAlerts
    .filter(a => a && typeof a === 'object')
    .map(a => {
      const level = String(a.level || 'INFO').toUpperCase();
      const message = String(a.formatted || a.text || a.klass || 'TrueNAS alert').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
      return {
        id: String(a.uuid || a.id || `${level}-${message.slice(0, 24)}`),
        level,
        message,
        dismissed: Boolean(a.dismissed),
        at: parseTrueNasTime(a.datetime, now),
        source: String(a.klass || 'truenas'),
      };
    });
}

export function normalizeInterfaces(rawInterfaces) {
  if (!Array.isArray(rawInterfaces)) return [];
  const out = [];
  for (const iface of rawInterfaces) {
    if (!iface || typeof iface !== 'object' || typeof iface.name !== 'string') continue;
    const aliases = Array.isArray(iface.state?.aliases) ? iface.state.aliases : (Array.isArray(iface.aliases) ? iface.aliases : []);
    for (const alias of aliases) {
      if (alias?.type === 'INET' && typeof alias.address === 'string' && !alias.address.startsWith('127.')) {
        out.push({name: iface.name, address: alias.address});
      }
    }
  }
  return out;
}

function spaceLevel(percent) {
  if (percent >= CRIT_DISK_PCT) return 'critical';
  if (percent >= WARN_DISK_PCT) return 'warn';
  return 'ok';
}

function isValidSnapshot(value) {
  return Boolean(
    value && typeof value === 'object'
    && typeof value.hostname === 'string' && value.hostname.length > 0
    && typeof value.platform === 'string'
    && typeof value.cpu === 'number' && Number.isFinite(value.cpu)
    && value.memory && typeof value.memory.percent === 'number' && Number.isFinite(value.memory.percent),
  );
}

export function createTrueNasAdapter({
  client,
  displayName,
  version = '2.7.1',
  timeoutMs = 10_000,
  baseBackoffMs = 15_000,
  maxBackoffMs = 300_000,
  failureThreshold = 3,
  staleAfterMs = 60_000,
  now = Date.now,
  random = Math.random,
} = {}) {
  if (!client || typeof client.call !== 'function') {
    throw new Error('createTrueNasAdapter requires a TrueNAS client');
  }

  let history = [];
  const bridgeEvents = [{message: 'TrueNAS bridge monitoring started', at: now()}];
  const recordEvent = message => {
    bridgeEvents.unshift({message: String(message).slice(0, 200), at: now()});
    bridgeEvents.splice(30);
  };

  async function optionalCall(method, params, signal) {
    try {
      return await client.call(method, params, {signal});
    } catch {
      return null;
    }
  }

  async function collectOnce({signal}) {
    const sysInfo = await client.call('system.info', [], {signal});
    if (!sysInfo || typeof sysInfo !== 'object' || typeof sysInfo.hostname !== 'string') {
      throw new Error('Unexpected system.info response from TrueNAS');
    }

    const endSec = Math.floor(now() / 1000);
    const startSec = endSec - 300;
    const graphsQuery = [{name: 'cpu'}, {name: 'memory'}, {name: 'interface'}];

    const [rawPools, rawDisks, rawAlerts, rawServices, rawInterfaces, rawAppsPrimary, rawGraphsPrimary] = await Promise.all([
      optionalCall('pool.query', [], signal),
      optionalCall('disk.query', [], signal),
      optionalCall('alert.list', [], signal),
      optionalCall('service.query', [], signal),
      optionalCall('interface.query', [], signal),
      optionalCall('app.query', [], signal),
      optionalCall('reporting.netdata_get_data', [graphsQuery, {start: startSec, end: endSec}], signal),
    ]);

    const rawApps = rawAppsPrimary ?? await optionalCall('chart.release.query', [], signal);
    const rawGraphs = rawGraphsPrimary ?? await optionalCall('reporting.get_data', [graphsQuery, {start: startSec, end: endSec}], signal);

    const t = now();
    const cpu = extractCpuPercent(rawGraphs, sysInfo);
    const memory = extractMemory(rawGraphs, sysInfo);
    const netRates = extractNetworkRates(rawGraphs);
    const pools = normalizePools(rawPools);
    const disk = aggregatePoolDisk(pools);
    const disks = normalizeDisks(rawDisks, pools, t);
    const containers = normalizeApps(rawApps);
    const services = normalizeServices(rawServices, client.allowControls());
    const alerts = normalizeAlerts(rawAlerts, t);
    const interfaces = normalizeInterfaces(rawInterfaces);

    const point = {at: t, cpu, memory: memory.percent, download: netRates.download, upload: netRates.upload};
    history.push(point);
    history = history.filter(p => t - p.at <= HISTORY_WINDOW_MS).slice(-HISTORY_MAX);

    const activeAlerts = alerts.filter(a => !a.dismissed);
    const unread = activeAlerts.filter(a => ['WARNING', 'ERROR', 'CRITICAL', 'ALERT', 'EMERGENCY'].includes(a.level)).length;
    const rawVersion = typeof sysInfo.version === 'string' && sysInfo.version.trim() ? sysInfo.version.trim() : 'TrueNAS SCALE';
    const platform = rawVersion.toLowerCase().includes('truenas') ? rawVersion : `TrueNAS SCALE ${rawVersion}`;
    const uptime = Math.max(0, finiteNumber(sysInfo.uptime_seconds, 0));
    const cores = Math.max(1, finiteNumber(sysInfo.cores, 1));
    const load = Array.isArray(sysInfo.loadavg) ? sysInfo.loadavg.slice(0, 3).map(v => finiteNumber(v, 0)) : [0, 0, 0];

    const space = pools.filter(p => p.total > 0).map(p => ({
      mount: p.name === 'boot-pool' ? '/' : `/mnt/${p.name}`,
      percent: p.percent,
      level: !p.healthy ? 'critical' : spaceLevel(p.percent),
      daysLeft: null,
    }));

    const features = {
      docker: {on: containers.available && containers.items.length > 0, detected: containers.available && containers.items.length > 0, forced: false, reason: containers.available ? `${containers.items.length} TrueNAS app${containers.items.length === 1 ? '' : 's'} detected` : 'TrueNAS Apps API unavailable'},
      tmux: {on: false, detected: false, forced: false, reason: 'Not applicable on TrueNAS SCALE'},
      ai: {on: false, detected: false, forced: false, reason: 'Not applicable on TrueNAS SCALE'},
      traffic: {on: false, detected: false, forced: false, reason: 'Not applicable on TrueNAS SCALE'},
      energy: {on: false, detected: false, forced: false, reason: 'Not applicable on TrueNAS SCALE'},
      gpu: {on: false, detected: false, forced: false, reason: 'Not collected by TrueNAS bridge'},
    };

    const alertEvents = activeAlerts.slice(0, 15).map(a => ({message: `[${a.level}] ${a.message}`, at: a.at}));
    const events = [...alertEvents, ...bridgeEvents].sort((a, b) => b.at - a.at).slice(0, 30);

    return {
      at: t,
      hostname: displayName || sysInfo.hostname,
      nasHostname: sysInfo.hostname,
      platform,
      truenasVersion: rawVersion,
      cpuModel: typeof sysInfo.model === 'string' ? sysInfo.model : undefined,
      cores,
      cpu,
      memory,
      disk,
      uptime,
      load,
      network: point,
      history: history.slice(),
      interfaces,
      containers,
      sessions: {available: false, error: 'Not supported on TrueNAS bridge', items: []},
      agents: [],
      models: [],
      ollamaOnline: false,
      processes: [],
      gpu: {available: false, items: []},
      disks,
      energy: {configured: false},
      features,
      events,
      space,
      alerts,
      alertsUnread: unread,
      services,
      pools,
      transport: client.transport(),
    };
  }

  const integration = createIntegration({
    name: 'truenas',
    collect: collectOnce,
    timeoutMs,
    baseBackoffMs,
    maxBackoffMs,
    failureThreshold,
    staleAfterMs,
    validate: isValidSnapshot,
    now,
    random,
  });

  async function currentSnapshot({maxAgeMs = 15_000, force = false} = {}) {
    const last = integration.lastGood();
    if (!force && last && now() - last.at <= maxAgeMs) {
      return {snapshot: last.value, health: integration.health()};
    }
    const {value, health} = await integration.run({force});
    return {snapshot: value, health};
  }

  function capabilities() {
    const base = ['status', 'metrics', 'storage', 'services', 'events', 'alerts'];
    if (client.allowControls()) base.push('actions');
    return base;
  }

  async function summary() {
    const {snapshot} = await currentSnapshot({maxAgeMs: 15_000});
    if (!snapshot) throw new Error('TrueNAS telemetry unavailable');
    return {
      displayName: displayName || snapshot.hostname,
      uptime: snapshot.uptime,
      cpu: {percent: snapshot.cpu},
      memory: {percent: snapshot.memory.percent, used: snapshot.memory.used, total: snapshot.memory.total},
      disk: snapshot.disk ? {used: snapshot.disk.used, total: snapshot.disk.total, percent: snapshot.disk.percent, mount: '/'} : null,
    };
  }

  async function statusObject(token) {
    const {snapshot, health} = await currentSnapshot({maxAgeMs: 5_000});
    if (!snapshot) throw new Error(health.reason ? `TrueNAS unavailable: ${health.reason}` : 'TrueNAS telemetry unavailable');
    return {
      at: snapshot.at,
      hostname: snapshot.hostname,
      user: 'truenas-bridge',
      platform: snapshot.platform,
      cpuModel: snapshot.cpuModel,
      cores: snapshot.cores,
      cpu: snapshot.cpu,
      memory: snapshot.memory,
      disk: snapshot.disk,
      uptime: snapshot.uptime,
      load: snapshot.load,
      network: snapshot.network,
      history: snapshot.history,
      interfaces: snapshot.interfaces,
      containers: snapshot.containers,
      sessions: snapshot.sessions,
      agents: [],
      models: [],
      ollamaOnline: false,
      processes: [],
      gpu: snapshot.gpu,
      disks: snapshot.disks,
      energy: snapshot.energy,
      features: snapshot.features,
      events: snapshot.events,
      space: snapshot.space,
      aiLimits: [],
      token,
      version,
      updateAvailable: false,
      alertsUnread: snapshot.alertsUnread,
      truenas: {
        version: snapshot.truenasVersion,
        transport: snapshot.transport,
        pools: snapshot.pools,
        health,
      },
    };
  }

  async function storage() {
    const {snapshot} = await currentSnapshot({maxAgeMs: 15_000});
    const pools = snapshot?.pools || [];
    return {
      mounts: pools.map(p => ({
        mount: p.name === 'boot-pool' ? '/' : `/mnt/${p.name}`,
        fstype: 'zfs',
        source: p.name,
        total: p.total,
        used: p.used,
        available: p.free,
        scan: null,
        running: null,
        lastError: p.healthy ? null : `Pool status: ${p.status}`,
        space: {percent: p.percent, level: !p.healthy ? 'critical' : spaceLevel(p.percent), forecast: null},
      })),
    };
  }

  async function power() {
    const {snapshot} = await currentSnapshot({maxAgeMs: 15_000});
    return {
      setupCommand: '',
      installed: false,
      serviceControl: client.allowControls(),
      config: {enabled: false, sleepTime: '00:00', wakeTime: '07:00', blockSsh: false, blockTmux: false, services: {}},
      timezone: 'UTC',
      timerState: 'inactive',
      nextAttempt: null,
      lastAttempt: null,
      lastOutcome: 'Not applicable on TrueNAS SCALE',
      lastReasons: [],
      services: snapshot?.services || [],
    };
  }

  async function alerts() {
    const {snapshot, health} = await currentSnapshot({maxAgeMs: 15_000});
    const items = snapshot?.alerts || [];
    return {
      unread: snapshot?.alertsUnread || 0,
      items,
      health,
    };
  }

  async function runAction({kind, id, action}) {
    if (!client.allowControls()) {
      throw new Error('Controls are disabled on this TrueNAS bridge (read-only mode)');
    }
    const {snapshot} = await currentSnapshot({maxAgeMs: 15_000});
    if (!snapshot) throw new Error('TrueNAS telemetry unavailable');

    if (kind === 'service') {
      if (!['start', 'stop', 'restart'].includes(action)) throw new Error('Unsupported service action');
      const svc = snapshot.services.find(s => s.id === id || s.unit === id);
      if (!svc) throw new Error('Unknown TrueNAS service');
      await client.call(`service.${action}`, [svc.unit]);
      recordEvent(`TrueNAS service ${svc.unit}: ${action}`);
      await currentSnapshot({force: true});
      return {output: `${svc.name}: ${action} requested`};
    }

    if (kind === 'docker') {
      if (!['start', 'stop'].includes(action)) throw new Error('Unsupported TrueNAS app action');
      const app = snapshot.containers.items.find(c => c.ID === id || c.Names === id);
      if (!app) throw new Error('Unknown TrueNAS app');
      await client.call(`app.${action}`, [app.Names]);
      recordEvent(`TrueNAS app ${app.Names}: ${action}`);
      await currentSnapshot({force: true});
      return {output: `${app.Names}: ${action} requested`};
    }

    throw new Error('Unsupported action on TrueNAS bridge');
  }

  return {
    collect: opts => integration.run(opts),
    health: () => integration.health(),
    lastGood: () => integration.lastGood(),
    capabilities,
    features: () => integration.lastGood()?.value?.features ?? {
      docker: {on: false, detected: false, forced: false, reason: 'Checking TrueNAS apps'},
      tmux: {on: false, detected: false, forced: false, reason: 'Not applicable on TrueNAS SCALE'},
      ai: {on: false, detected: false, forced: false, reason: 'Not applicable on TrueNAS SCALE'},
      traffic: {on: false, detected: false, forced: false, reason: 'Not applicable on TrueNAS SCALE'},
      energy: {on: false, detected: false, forced: false, reason: 'Not applicable on TrueNAS SCALE'},
      gpu: {on: false, detected: false, forced: false, reason: 'Not collected by TrueNAS bridge'},
    },
    platform: () => integration.lastGood()?.value?.platform ?? 'TrueNAS SCALE',
    summary,
    statusObject,
    storage,
    power,
    alerts,
    runAction,
    recordEvent,
  };
}
