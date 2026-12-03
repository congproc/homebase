import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregatePoolDisk,
  createTrueNasAdapter,
  extractCpuPercent,
  extractMemory,
  normalizePools,
} from '../server/truenas-adapter.mjs';

function makeFixtures() {
  const GiB = 1024 ** 3;
  const TiB = 1024 ** 4;
  return {
    'system.info': {
      hostname: 'truenas-scale',
      version: 'TrueNAS-SCALE-25.04.1',
      uptime_seconds: 86400 * 5 + 3600,
      loadavg: [0.42, 0.38, 0.31],
      model: 'Intel(R) Xeon(R) E-2356G CPU @ 3.20GHz',
      cores: 12,
      physmem: 32 * GiB,
    },
    'pool.query': [
      {
        name: 'boot-pool',
        status: 'ONLINE',
        healthy: true,
        size: 120 * GiB,
        allocated: 12 * GiB,
        free: 108 * GiB,
        topology: {data: [{disk: 'nvme0n1'}]},
      },
      {
        name: 'tank',
        status: 'ONLINE',
        healthy: true,
        size: 16 * TiB,
        allocated: 14 * TiB,
        free: 2 * TiB,
        topology: {data: [{children: [{disk: 'sda'}, {disk: 'sdb'}]}]},
      },
    ],
    'disk.query': [
      {name: 'nvme0n1', model: 'Samsung 980 PRO', serial: 'S123', size: 120 * GiB, type: 'SSD', bus: 'NVMe', pool: 'boot-pool', temperature: 36},
      {name: 'sda', model: 'WDC WD80EFBX', serial: 'WD001', size: 8 * TiB, type: 'HDD', bus: 'SATA', rotationrate: 7200, temperature: 34},
      {name: 'sdb', model: 'WDC WD80EFBX', serial: 'WD002', size: 8 * TiB, type: 'HDD', bus: 'SATA', rotationrate: 7200, temperature: 35},
    ],
    'alert.list': [
      {uuid: 'a-1', level: 'WARNING', formatted: 'Pool tank capacity is at 88%', dismissed: false, datetime: {$date: 1_700_000_000_000}, klass: 'VolumeStatus'},
      {uuid: 'a-2', level: 'INFO', formatted: 'Scrub finished', dismissed: true, datetime: {$date: 1_699_999_000_000}, klass: 'ScrubFinished'},
    ],
    'service.query': [
      {id: 1, service: 'cifs', enable: true, state: 'RUNNING', pids: [1011]},
      {id: 2, service: 'nfs', enable: false, state: 'STOPPED', pids: []},
    ],
    'app.query': [
      {id: 'immich', name: 'immich', state: 'RUNNING', human_version: '1.132.0', active_workloads: {used_ports: [{host_ports: [{host_port: 2283}], container_port: 2283}]}},
    ],
    'interface.query': [
      {name: 'eno1', state: {aliases: [{type: 'INET', address: '192.168.1.50'}]}},
    ],
    'reporting.netdata_get_data': [
      {name: 'cpu', legend: ['time', 'user', 'system', 'idle'], data: [[1700000000, 12.4, 3.6, 84.0]]},
      {name: 'memory', legend: ['time', 'free', 'cached', 'buffers', 'arc', 'used'], data: [[1700000000, 6 * GiB, 2 * GiB, 0, 18 * GiB, 6 * GiB]]},
      {name: 'interface', legend: ['time', 'received', 'sent'], data: [[1700000000, 800, 200]]},
    ],
  };
}

test('extractCpuPercent and extractMemory handle Netdata graphs and ZFS ARC reclaimable memory', () => {
  const GiB = 1024 ** 3;
  const sysInfo = {cores: 8, loadavg: [1.6, 1.0, 0.5], physmem: 32 * GiB};
  assert.equal(extractCpuPercent([{name: 'cpu', legend: ['time', 'idle'], data: [[1, 82.5]]}], sysInfo), 17.5);
  // Fallback to loadavg when reporting graph is missing
  assert.equal(extractCpuPercent(null, sysInfo), 20);

  // 32 GiB total: 6 free + 2 cached + 18 ARC = 26 GiB reclaimable -> 6 GiB active used (~19%)
  const mem = extractMemory(
    [{name: 'memory', legend: ['time', 'free', 'cached', 'arc', 'used'], data: [[1, 6 * GiB, 2 * GiB, 18 * GiB, 6 * GiB]]}],
    sysInfo,
  );
  assert.equal(mem.total, 32 * GiB);
  assert.equal(mem.used, 6 * GiB);
  assert.equal(mem.percent, 19);
});

test('aggregatePoolDisk prefers data pools over boot-pool and emits mount "/"', () => {
  const pools = normalizePools([
    {name: 'boot-pool', status: 'ONLINE', healthy: true, size: 100, allocated: 10, free: 90},
    {name: 'tank', status: 'ONLINE', healthy: true, size: 1000, allocated: 880, free: 120},
  ]);
  assert.deepEqual(aggregatePoolDisk(pools), {used: 880, total: 1000, percent: 88, mount: '/'});

  const bootOnly = normalizePools([{name: 'boot-pool', status: 'ONLINE', healthy: true, size: 100, allocated: 25, free: 75}]);
  assert.deepEqual(aggregatePoolDisk(bootOnly), {used: 25, total: 100, percent: 25, mount: '/'});
});

test('createTrueNasAdapter maps telemetry into Homebase summary, status, storage, power, and alerts', async () => {
  const fixtures = makeFixtures();
  const mockClient = {
    async call(method) {
      if (Object.hasOwn(fixtures, method)) return fixtures[method];
      throw new Error(`Unexpected method ${method}`);
    },
    transport: () => 'ws',
    allowControls: () => false,
  };

  let clock = 1_700_000_000_000;
  const adapter = createTrueNasAdapter({client: mockClient, displayName: 'nas-home', now: () => clock});

  const sum = await adapter.summary();
  assert.equal(sum.displayName, 'nas-home');
  assert.equal(sum.cpu.percent, 16);
  assert.equal(sum.memory.percent, 19);
  assert.equal(sum.disk.mount, '/');
  assert.equal(sum.disk.percent, 88);

  const status = await adapter.statusObject('tok-123');
  assert.equal(status.platform, 'TrueNAS-SCALE-25.04.1');
  assert.equal(status.token, 'tok-123');
  assert.equal(status.alertsUnread, 1);
  assert.equal(status.disks.available, true);
  assert.equal(status.disks.items.length, 3);
  assert.equal(status.disks.items.find(d => d.name === 'sda').volumes[0].name, 'tank');
  assert.equal(status.containers.items.length, 1);
  assert.equal(status.containers.items[0].Names, 'immich');
  assert.equal(status.containers.items[0].State, 'running');
  assert.equal(status.features.docker.on, true);
  assert.equal(status.features.ai.on, false);
  assert.equal(status.features.tmux.on, false);
  assert.equal(status.features.energy.on, false);
  assert.equal(status.space.find(s => s.mount === '/mnt/tank').level, 'warn');
  assert.deepEqual(adapter.capabilities(), ['status', 'metrics', 'storage', 'services', 'events', 'alerts']);

  const st = await adapter.storage();
  assert.equal(st.mounts.length, 2);
  assert.equal(st.mounts[1].fstype, 'zfs');

  const pw = await adapter.power();
  assert.equal(pw.installed, false);
  assert.equal(pw.serviceControl, false);
  assert.equal(pw.services.length, 2);
  assert.equal(pw.services[0].id, 'truenas:cifs');
  assert.equal(pw.services[0].state, 'active');

  const al = await adapter.alerts();
  assert.equal(al.unread, 1);
  assert.equal(al.items.length, 2);

  // Read-only default blocks control actions
  await assert.rejects(() => adapter.runAction({kind: 'service', id: 'truenas:cifs', action: 'restart'}), /read-only/i);
});

test('createTrueNasAdapter isolates TrueNAS failures with degraded/stale last-good fallback and circuit breaker', async () => {
  const fixtures = makeFixtures();
  let fail = false;
  let calls = 0;
  const mockClient = {
    async call(method) {
      if (method === 'system.info') calls++;
      if (fail) throw new Error('ECONNREFUSED');
      return fixtures[method] ?? null;
    },
    transport: () => 'rest',
    allowControls: () => false,
  };

  let clock = 1_700_000_000_000;
  const adapter = createTrueNasAdapter({
    client: mockClient,
    baseBackoffMs: 10_000,
    failureThreshold: 2,
    staleAfterMs: 30_000,
    now: () => clock,
    random: () => 1, // deterministic full backoff
  });

  // Initial good collection
  const first = await adapter.summary();
  assert.equal(first.cpu.percent, 16);
  assert.equal(adapter.health().state, 'healthy');

  // TrueNAS goes offline -> fails, returns last-good cached data marked degraded
  fail = true;
  clock += 20_000;
  const degraded = await adapter.summary();
  assert.equal(degraded.cpu.percent, 16);
  assert.equal(adapter.health().state, 'degraded');
  assert.equal(adapter.health().source, 'cache');

  // After backoff and stale threshold -> second failure opens circuit and ages to stale
  clock += 15_000;
  const stale = await adapter.summary();
  assert.equal(stale.cpu.percent, 16);
  assert.equal(adapter.health().state, 'stale');
  assert.equal(adapter.health().circuit, 'open');

  // Calls during open circuit do not hammer TrueNAS
  const callsWhenOpen = calls;
  await adapter.collect();
  assert.equal(calls, callsWhenOpen);

  // TrueNAS recovers after backoff window
  fail = false;
  clock += 25_000;
  await adapter.collect();
  assert.equal(adapter.health().state, 'healthy');
  assert.equal(adapter.health().circuit, 'closed');
});

test('createTrueNasAdapter dispatches allowlisted service and app controls only when allowControls is true', async () => {
  const fixtures = makeFixtures();
  const dispatched = [];
  const mockClient = {
    async call(method, params) {
      if (method.startsWith('service.') && method !== 'service.query') {
        dispatched.push({method, params});
        return true;
      }
      if (method.startsWith('app.') && method !== 'app.query') {
        dispatched.push({method, params});
        return true;
      }
      return fixtures[method] ?? null;
    },
    transport: () => 'ws',
    allowControls: () => true,
  };

  const adapter = createTrueNasAdapter({client: mockClient});
  assert.ok(adapter.capabilities().includes('actions'));

  await adapter.runAction({kind: 'service', id: 'truenas:cifs', action: 'restart'});
  await adapter.runAction({kind: 'docker', id: 'immich', action: 'stop'});
  assert.deepEqual(dispatched, [
    {method: 'service.restart', params: ['cifs']},
    {method: 'app.stop', params: ['immich']},
  ]);

  await assert.rejects(() => adapter.runAction({kind: 'service', id: 'truenas:unknown', action: 'restart'}), /Unknown TrueNAS service/);
  await assert.rejects(() => adapter.runAction({kind: 'docker', id: 'immich', action: 'logs'}), /Unsupported TrueNAS app action/);
  await assert.rejects(() => adapter.runAction({kind: 'tmux', id: 'main', action: 'kill'}), /Unsupported action/);
});
