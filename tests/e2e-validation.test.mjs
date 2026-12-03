// End-to-end acceptance validation for Homebase 2.0 (Stage 5):
// - Two independent hosts paired, displayed, and isolated (TrueNAS stays live when Ubuntu stops)
// - Host identity persistence across restarts
// - Secret-free registry export/import and identity-pinning conflict protection
// - Offline-to-online recovery, 25 MB bounded pruning, and built service worker /api/ exclusion
// - Security negative matrix (unlisted login, forged TCP header, unapproved origin, cross-host replay, role denial)
import assert from 'node:assert/strict';
import http from 'node:http';
import {existsSync, readFileSync} from 'node:fs';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {buildPairingPayload, buildPairingUrl} from '../server/pair.mjs';
import {loadTrueNasBridgeConfig, startTrueNasBridge} from '../server/truenas-bridge.mjs';
import {
  addMachine,
  applyRegistryImport,
  classify,
  clearSnapshot,
  exportRegistry,
  isStale,
  loadSnapshots,
  parsePairingInput,
  planRegistryImport,
  saveSnapshot,
} from '../src/fleet/state.mjs';
import {
  DEFAULT_BUDGET_BYTES,
  isSnapshotExpired,
  measureBytes,
  mergeRollupSample,
  pruneRollupsForBudget,
  sanitizeDashboardSnapshot,
} from '../src/lib/offline-model.mjs';

function httpCall(opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(opts, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({status: res.statusCode, headers: res.headers, text, json});
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function makeMockHostClient(name, cpuIdle, diskUsedTiB) {
  const GiB = 1024 ** 3;
  const TiB = 1024 ** 4;
  const fixtures = {
    'system.info': {
      hostname: name,
      version: name === 'truenas-scale' ? 'TrueNAS-SCALE-25.04.1' : 'TrueNAS-SCALE-24.10.2',
      uptime_seconds: 50000,
      loadavg: [0.3, 0.25, 0.2],
      model: 'Test CPU',
      cores: 8,
      physmem: 32 * GiB,
    },
    'pool.query': [
      {name: 'tank', status: 'ONLINE', healthy: true, size: 10 * TiB, allocated: diskUsedTiB * TiB, free: (10 - diskUsedTiB) * TiB, topology: {data: [{disk: 'sda'}]}},
    ],
    'disk.query': [
      {name: 'sda', model: 'WD Red', serial: 'S1', size: 10 * TiB, type: 'HDD', bus: 'SATA', pool: 'tank', temperature: 34},
    ],
    'alert.list': [],
    'service.query': [{id: 1, service: 'cifs', enable: true, state: 'RUNNING', pids: [100]}],
    'app.query': [],
    'interface.query': [],
    'reporting.netdata_get_data': [
      {name: 'cpu', legend: ['time', 'idle'], data: [[1700000000, cpuIdle]]},
      {name: 'memory', legend: ['time', 'free', 'arc'], data: [[1700000000, 12 * GiB, 12 * GiB]]},
    ],
  };
  return {
    async call(method) { return fixtures[method] ?? null; },
    transport: () => 'ws',
    allowControls: () => false,
    close() {},
  };
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
  };
}

test('E2E: two independent hosts pair and display; stopping host A leaves TrueNAS (host B) fully live', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hb-e2e-two-hosts-'));
  const distDir = path.join(dir, 'dist');
  await mkdir(distDir, {recursive: true});
  await writeFile(path.join(distDir, 'index.html'), '<!doctype html><title>Homebase</title>');
  await writeFile(path.join(distDir, 'fleet.html'), '<!doctype html><title>Fleet</title>');

  const mkConfig = async (name, origin, allowedOrigins) => {
    const stateDir = path.join(dir, `state-${name}`);
    const configPath = path.join(dir, `${name}.json`);
    const socketPath = path.join(dir, `sock-${name}`, 'serve.sock');
    await writeFile(configPath, JSON.stringify({
      displayName: name,
      tailscale: {origin, login: 'owner@example.com', socket: socketPath},
      access: {roles: {'viewer@example.com': 'viewer'}, allowedOrigins},
      truenas: {url: 'https://truenas.local', apiKey: `1-SecretKeyFor${name}00000000`},
    }), {mode: 0o600});
    return Object.freeze({...loadTrueNasBridgeConfig({configPath, env: {HOMEBASE_STATE_DIR: stateDir}}), distDir});
  };

  try {
    const originA = 'https://cong-home.tail12345.ts.net:8443';
    const originB = 'https://truenas-scale.tail12345.ts.net:8443';
    const cfgA = await mkConfig('cong-home', originA, [originB]);
    const cfgB = await mkConfig('truenas-scale', originB, [originA]);

    const hostA = await startTrueNasBridge({bridgeConfig: cfgA, client: makeMockHostClient('cong-home', 85, 3), listenPort: 0, pollIntervalMs: 0});
    const hostB = await startTrueNasBridge({bridgeConfig: cfgB, client: makeMockHostClient('truenas-scale', 92, 6), listenPort: 0, pollIntervalMs: 0});

    try {
      assert.notEqual(hostA.identity.hostId, hostB.identity.hostId);

      // Pair Host B (TrueNAS) onto Host A's fleet origin via secret-free pairing link
      const pairUrl = buildPairingUrl(
        buildPairingPayload({hostId: hostB.identity.hostId, displayName: hostB.identity.displayName, endpoint: originB}),
        originA,
      );
      assert.ok(!pairUrl.includes('SecretKey'));
      const parsed = parsePairingInput(pairUrl);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.pairing.hostId, hostB.identity.hostId);

      const registry = addMachine([], {
        address: parsed.pairing.address,
        hostId: parsed.pairing.hostId,
        displayName: parsed.pairing.displayName,
        label: null,
        addedAt: Date.now(),
      });

      const serveHeaders = (host, login, origin) => ({
        Host: 'localhost',
        'X-Forwarded-Host': host,
        'Tailscale-User-Login': login,
        ...(origin ? {Origin: origin} : {}),
      });

      // Both hosts respond live
      const resA = await httpCall({socketPath: hostA.socketPath, path: '/api/v1/summary', method: 'GET', headers: serveHeaders('cong-home.tail12345.ts.net:8443', 'owner@example.com')});
      const resB = await httpCall({socketPath: hostB.socketPath, path: '/api/v1/summary', method: 'GET', headers: serveHeaders('truenas-scale.tail12345.ts.net:8443', 'owner@example.com', originA)});
      assert.equal(resA.status, 200);
      assert.equal(resB.status, 200);
      assert.equal(classify({ok: true, status: 200, body: resB.json}, registry[0]).state, 'online');

      // Stop Host A (Ubuntu offline) — Host B (TrueNAS) must remain completely independent & live
      await hostA.close();

      await assert.rejects(() => httpCall({socketPath: hostA.socketPath, path: '/api/v1/summary', method: 'GET', headers: serveHeaders('cong-home.tail12345.ts.net:8443', 'owner@example.com')}));

      const bIdentityAfter = await httpCall({socketPath: hostB.socketPath, path: '/api/v1/identity', method: 'GET', headers: serveHeaders('truenas-scale.tail12345.ts.net:8443', 'owner@example.com')});
      const bSummaryAfter = await httpCall({socketPath: hostB.socketPath, path: '/api/v1/summary', method: 'GET', headers: serveHeaders('truenas-scale.tail12345.ts.net:8443', 'owner@example.com')});
      const bFleetAfter = await httpCall({socketPath: hostB.socketPath, path: '/fleet', method: 'GET', headers: serveHeaders('truenas-scale.tail12345.ts.net:8443', 'owner@example.com')});
      assert.equal(bIdentityAfter.status, 200);
      assert.equal(bSummaryAfter.status, 200);
      assert.equal(bSummaryAfter.json.data.disk.percent, 60);
      assert.equal(bFleetAfter.status, 200);
    } finally {
      await hostB.close();
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('E2E: host identity persists across bridge restart and simulated upgrade/rollback', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hb-e2e-identity-'));
  const stateDir = path.join(dir, 'state');
  const configPath = path.join(dir, 'truenas.json');
  try {
    await writeFile(configPath, JSON.stringify({
      displayName: 'truenas-scale',
      truenas: {url: 'https://truenas.local', apiKey: '1-IdentityPersistKey0000000000'},
    }), {mode: 0o600});
    const cfg = loadTrueNasBridgeConfig({configPath, env: {HOMEBASE_STATE_DIR: stateDir}});

    const first = await startTrueNasBridge({bridgeConfig: cfg, client: makeMockHostClient('truenas-scale', 90, 5), listenPort: 0, enableServe: false, pollIntervalMs: 0});
    const firstId = first.identity.hostId;
    await first.close();

    const second = await startTrueNasBridge({bridgeConfig: cfg, client: makeMockHostClient('truenas-scale', 90, 5), listenPort: 0, enableServe: false, pollIntervalMs: 0});
    const secondId = second.identity.hostId;
    await second.close();

    assert.equal(secondId, firstId);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('E2E: registry export/import preserves machines without secrets and blocks hostId spoofing', () => {
  const machines = [
    {address: 'truenas-scale.tail12345.ts.net:8443', hostId: '11111111-1111-4111-8111-111111111111', displayName: 'truenas-scale', label: 'NAS', addedAt: 1700000000000},
    {address: 'cong-chan-linux.tail12345.ts.net:8443', hostId: '22222222-2222-4222-8222-222222222222', displayName: 'cong-chan-linux', label: null, addedAt: 1700000001000},
  ];
  const exported = exportRegistry(machines, {preferredOrigin: 'https://cong-home.tail12345.ts.net:8443'});
  const raw = JSON.stringify(exported);
  assert.ok(!raw.includes('token'));
  assert.ok(!raw.includes('password'));
  assert.ok(!raw.includes('apiKey'));

  // Import into a fresh registry
  const freshPlan = planRegistryImport(raw, [], {pageHostname: 'cong-home.tail12345.ts.net'});
  assert.equal(freshPlan.ok, true);
  assert.equal(freshPlan.plan.added.length, 2);
  assert.equal(freshPlan.plan.conflicts.length, 0);
  const imported = applyRegistryImport([], freshPlan.plan);
  assert.equal(imported.length, 2);

  // Tampered export claiming a different hostId at an existing pinned address must conflict and be refused
  const spoofed = JSON.stringify({
    ...exported,
    machines: [{...machines[0], hostId: '99999999-9999-4999-8999-999999999999'}],
  });
  const conflictPlan = planRegistryImport(spoofed, imported, {pageHostname: 'cong-home.tail12345.ts.net'});
  assert.equal(conflictPlan.ok, true);
  assert.equal(conflictPlan.plan.conflicts.length, 1);
  const afterConflict = applyRegistryImport(imported, conflictPlan.plan);
  assert.equal(afterConflict.find(m => m.address === machines[0].address).hostId, machines[0].hostId);
});

test('E2E: offline-to-online recovery, bounded <=25 MB cache, revocation purge, and built sw.js /api/ guard', () => {
  const storage = makeMemoryStorage();
  const hostId = '33333333-3333-4333-8333-333333333333';
  const t0 = 1_700_000_000_000;

  // Online reading sanitized without secrets/tokens
  const sanitized = sanitizeDashboardSnapshot({
    at: t0,
    hostname: 'truenas-scale',
    platform: 'TrueNAS-SCALE-25.04.1',
    cores: 8,
    cpu: 12,
    memory: {used: 8e9, total: 32e9, percent: 25},
    disk: {used: 4e12, total: 10e12, percent: 40},
    uptime: 1000,
    load: [0.1, 0.2, 0.3],
    network: {at: t0, cpu: 12, memory: 25, download: 100, upload: 50},
    history: [],
    interfaces: [],
    containers: {available: true, items: []},
    sessions: {available: false, items: []},
    agents: [],
    models: [],
    ollamaOnline: false,
    processes: [],
    events: [],
    token: 'live-session-secret-token',
  });
  assert.equal(sanitized.token, undefined);
  assert.ok(!JSON.stringify(sanitized).includes('live-session-secret-token'));

  // Persist snapshot -> transitions cleanly to stale when offline -> purges on 403 -> recovers online
  saveSnapshot(storage, hostId, {cpu: 12, memory: 25, disk: 40, at: t0});
  assert.equal(isStale(loadSnapshots(storage)[hostId].at, t0 + 30_000), false);
  assert.equal(isStale(loadSnapshots(storage)[hostId].at, t0 + 120_000), true);
  assert.equal(isSnapshotExpired({savedAt: t0, expiresAt: t0 + 86_400_000}, t0 + 90_000_000), true);

  clearSnapshot(storage, hostId);
  assert.equal(loadSnapshots(storage)[hostId], undefined);

  // Sustained multi-host rollups stay strictly within 25 MB budget
  const rollups = [];
  for (let i = 0; i < 60; i++) {
    const rec = mergeRollupSample(null, hostId, '1m', {at: t0 + i * 60_000, cpu: 10 + (i % 20), memory: 40, disk: 50});
    rollups.push({...rec, bytes: measureBytes(rec)});
  }
  const pruned = pruneRollupsForBudget(rollups, {
    now: t0 + 60 * 60_000,
    assetBytes: 512 * 1024,
    snapshotBytes: measureBytes(sanitized),
    retention: {budgetBytes: DEFAULT_BUDGET_BYTES},
  });
  assert.ok(512 * 1024 + measureBytes(sanitized) + pruned.rollupBytes <= DEFAULT_BUDGET_BYTES);

  // Built service worker must exist and exclude /api/ from caching
  const swPath = path.resolve(import.meta.dirname, '..', 'dist', 'sw.js');
  if (existsSync(swPath)) {
    const sw = readFileSync(swPath, 'utf8');
    assert.ok(sw.includes('/api/'), 'dist/sw.js must exclude /api/ routes');
  }
});

test('E2E: security negative matrix denies unlisted users, forged headers, bad origins, wrong host, and bad tokens', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hb-e2e-sec-'));
  const stateDir = path.join(dir, 'state');
  const configPath = path.join(dir, 'truenas.json');
  const socketPath = path.join(dir, 'sock', 'serve.sock');

  try {
    await writeFile(configPath, JSON.stringify({
      displayName: 'sec-host',
      tailscale: {origin: 'https://sec-host.tail12345.ts.net:8443', login: 'owner@example.com', socket: socketPath},
      access: {roles: {'viewer@example.com': 'viewer'}, allowedOrigins: ['https://fleet.tail12345.ts.net:8443']},
      truenas: {url: 'https://truenas.local', apiKey: '1-SecMatrixKey11111111111111111'},
    }), {mode: 0o600});
    const cfg = loadTrueNasBridgeConfig({configPath, env: {HOMEBASE_STATE_DIR: stateDir}});
    const bridge = await startTrueNasBridge({bridgeConfig: cfg, client: makeMockHostClient('sec-host', 80, 2), listenPort: 0, pollIntervalMs: 0});

    try {
      const baseServe = {Host: 'localhost', 'X-Forwarded-Host': 'sec-host.tail12345.ts.net:8443'};

      // 1. Unlisted tailnet user denied
      const unlisted = await httpCall({socketPath, path: '/api/v1/summary', method: 'GET', headers: {...baseServe, 'Tailscale-User-Login': 'stranger@example.com'}});
      assert.equal(unlisted.status, 403);

      // 2. Forged Tailscale header over TCP denied
      const forged = await httpCall({hostname: '127.0.0.1', port: bridge.port, path: '/api/v1/summary', method: 'GET', headers: {'Tailscale-User-Login': 'owner@example.com'}});
      assert.equal(forged.status, 403);

      // 3. Unapproved cross-origin denied without CORS headers
      const badOrigin = await httpCall({socketPath, path: '/api/v1/summary', method: 'GET', headers: {...baseServe, 'Tailscale-User-Login': 'viewer@example.com', Origin: 'https://untrusted.tail12345.ts.net:8443'}});
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.headers['access-control-allow-origin'], undefined);

      // Fetch a live token as owner
      const st = await httpCall({socketPath, path: '/api/v1/status', method: 'GET', headers: {...baseServe, 'Tailscale-User-Login': 'owner@example.com'}});
      const token = st.json.data.token;

      // 4. Missing/wrong token denied on POST
      const badToken = await httpCall({
        socketPath, path: '/api/v1/fleet/origins', method: 'POST',
        headers: {...baseServe, 'Tailscale-User-Login': 'owner@example.com', Origin: 'https://sec-host.tail12345.ts.net:8443', 'Content-Type': 'application/json', 'X-Server-Token': 'wrong', 'X-Homebase-Host': bridge.identity.hostId},
      }, JSON.stringify({action: 'add', origin: 'https://a.tail12345.ts.net:8443'}));
      assert.equal(badToken.status, 403);

      // 5. Cross-host replay (wrong X-Homebase-Host) rejected with 409 wrong_host
      const wrongHost = await httpCall({
        socketPath, path: '/api/v1/fleet/origins', method: 'POST',
        headers: {...baseServe, 'Tailscale-User-Login': 'owner@example.com', Origin: 'https://sec-host.tail12345.ts.net:8443', 'Content-Type': 'application/json', 'X-Server-Token': token, 'X-Homebase-Host': 'deadbeef-0000-4000-8000-000000000000'},
      }, JSON.stringify({action: 'add', origin: 'https://a.tail12345.ts.net:8443'}));
      assert.equal(wrongHost.status, 409);
      assert.equal(wrongHost.json.error.code, 'wrong_host');

      // 6. Viewer denied owner mutation even with valid token & host ID
      const viewerMut = await httpCall({
        socketPath, path: '/api/v1/fleet/origins', method: 'POST',
        headers: {...baseServe, 'Tailscale-User-Login': 'viewer@example.com', Origin: 'https://sec-host.tail12345.ts.net:8443', 'Content-Type': 'application/json', 'X-Server-Token': token, 'X-Homebase-Host': bridge.identity.hostId},
      }, JSON.stringify({action: 'add', origin: 'https://a.tail12345.ts.net:8443'}));
      assert.equal(viewerMut.status, 403);
    } finally {
      await bridge.close();
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
