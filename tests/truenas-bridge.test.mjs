import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {loadTrueNasBridgeConfig, startTrueNasBridge} from '../server/truenas-bridge.mjs';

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

function makeMockClient({allowControls = false} = {}) {
  const GiB = 1024 ** 3;
  const TiB = 1024 ** 4;
  const fixtures = {
    'system.info': {
      hostname: 'truenas-scale',
      version: 'TrueNAS-SCALE-25.04.1',
      uptime_seconds: 120000,
      loadavg: [0.25, 0.2, 0.15],
      model: 'Intel Xeon',
      cores: 8,
      physmem: 32 * GiB,
    },
    'pool.query': [
      {name: 'tank', status: 'ONLINE', healthy: true, size: 10 * TiB, allocated: 4 * TiB, free: 6 * TiB, topology: {data: [{disk: 'sda'}]}},
    ],
    'disk.query': [
      {name: 'sda', model: 'WD Red', serial: 'SER1', size: 10 * TiB, type: 'HDD', bus: 'SATA', pool: 'tank', temperature: 34},
    ],
    'alert.list': [],
    'service.query': [{id: 1, service: 'cifs', enable: true, state: 'RUNNING', pids: [500]}],
    'app.query': [{id: 'plex', name: 'plex', state: 'RUNNING', human_version: '1.41'}],
    'interface.query': [{name: 'eno1', state: {aliases: [{type: 'INET', address: '192.168.1.50'}]}}],
    'reporting.netdata_get_data': [
      {name: 'cpu', legend: ['time', 'idle'], data: [[1700000000, 91.5]]},
      {name: 'memory', legend: ['time', 'free', 'arc'], data: [[1700000000, 8 * GiB, 16 * GiB]]},
    ],
  };
  return {
    async call(method) {
      if (method.startsWith('service.') && method !== 'service.query') return true;
      return fixtures[method] ?? null;
    },
    transport: () => 'ws',
    allowControls: () => allowControls,
    close() {},
  };
}

test('TrueNAS bridge enforces Serve Unix socket, CORS, RBAC, host binding, audit, and independent /fleet serving', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hb-tn-bridge-'));
  const stateDir = path.join(dir, 'state');
  const distDir = path.join(dir, 'dist');
  const configPath = path.join(dir, 'truenas.json');
  const socketPath = path.join(dir, 'sock', 'serve.sock');

  try {
    await writeFile(configPath, JSON.stringify({
      displayName: 'truenas-scale',
      tailscale: {
        origin: 'https://truenas-scale.tail12345.ts.net:8443',
        login: 'owner@example.com',
        socket: socketPath,
      },
      access: {
        roles: {
          'viewer@example.com': 'viewer',
          'operator@example.com': 'operator',
        },
        allowedOrigins: ['https://cong-home.tail12345.ts.net:8443'],
      },
      truenas: {
        url: 'https://truenas.local',
        apiKey: '1-NeverLeakThisBridgeKey9999999999',
        allowControls: true,
      },
    }), {mode: 0o600});

    await import('node:fs/promises').then(fs => fs.mkdir(distDir, {recursive: true}));
    await writeFile(path.join(distDir, 'index.html'), '<!doctype html><title>Homebase</title>');
    await writeFile(path.join(distDir, 'fleet.html'), '<!doctype html><title>Fleet</title>');

    const loaded = loadTrueNasBridgeConfig({
      configPath,
      env: {HOMEBASE_STATE_DIR: stateDir},
    });
    const bridgeConfig = Object.freeze({...loaded, distDir});
    const bridge = await startTrueNasBridge({
      bridgeConfig,
      client: makeMockClient({allowControls: true}),
      listenPort: 0,
      pollIntervalMs: 0,
    });

    try {
      // Socket permissions (0700 parent, 0600 socket)
      assert.equal((await stat(path.dirname(socketPath))).mode & 0o777, 0o700);
      assert.equal((await stat(socketPath)).mode & 0o777, 0o600);

      // 1. Local TCP works for same-UID owner and rejects forged tailscale headers
      const tcpIdentity = await httpCall({hostname: '127.0.0.1', port: bridge.port, path: '/api/v1/identity', method: 'GET'});
      assert.equal(tcpIdentity.status, 200);
      assert.equal(tcpIdentity.json.hostId, bridge.identity.hostId);
      assert.equal(tcpIdentity.json.displayName, 'truenas-scale');
      assert.equal(tcpIdentity.json.platform, 'TrueNAS-SCALE-25.04.1');
      assert.ok(tcpIdentity.json.capabilities.includes('storage'));
      assert.ok(!tcpIdentity.json.capabilities.includes('ai'));
      assert.ok(!tcpIdentity.json.capabilities.includes('power'));

      const forgedTcp = await httpCall({
        hostname: '127.0.0.1',
        port: bridge.port,
        path: '/api/v1/identity',
        method: 'GET',
        headers: {'Tailscale-User-Login': 'owner@example.com'},
      });
      assert.equal(forgedTcp.status, 403);
      assert.match(forgedTcp.json.error.message, /Forged identity header/i);

      // 2. Serve socket: allowed fleet origin gets CORS on summary & identity, denied on status
      const serveHeaders = (login, origin) => ({
        Host: 'localhost',
        'X-Forwarded-Host': 'truenas-scale.tail12345.ts.net:8443',
        'Tailscale-User-Login': login,
        ...(origin ? {Origin: origin} : {}),
      });

      const fleetSummary = await httpCall({
        socketPath,
        path: '/api/v1/summary',
        method: 'GET',
        headers: serveHeaders('viewer@example.com', 'https://cong-home.tail12345.ts.net:8443'),
      });
      assert.equal(fleetSummary.status, 200);
      assert.equal(fleetSummary.headers['access-control-allow-origin'], 'https://cong-home.tail12345.ts.net:8443');
      assert.equal(fleetSummary.json.hostId, bridge.identity.hostId);
      assert.equal(fleetSummary.json.data.disk.mount, '/');
      assert.equal(fleetSummary.json.data.disk.percent, 40);
      assert.equal(fleetSummary.json.data.cpu.percent, 8.5);
      assert.equal(fleetSummary.json.data.memory.percent, 25);

      // Preflight OPTIONS allowed for fleet origin, denied for unapproved origin
      const okPreflight = await httpCall({
        socketPath,
        path: '/api/v1/summary',
        method: 'OPTIONS',
        headers: serveHeaders('viewer@example.com', 'https://cong-home.tail12345.ts.net:8443'),
      });
      assert.equal(okPreflight.status, 204);
      assert.equal(okPreflight.headers['access-control-allow-methods'], 'GET');

      const badOrigin = await httpCall({
        socketPath,
        path: '/api/v1/summary',
        method: 'GET',
        headers: serveHeaders('viewer@example.com', 'https://evil.example.com'),
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.headers['access-control-allow-origin'], undefined);

      // Cross-origin status is forbidden even for an allowed fleet origin
      const crossStatus = await httpCall({
        socketPath,
        path: '/api/v1/status',
        method: 'GET',
        headers: serveHeaders('viewer@example.com', 'https://cong-home.tail12345.ts.net:8443'),
      });
      assert.equal(crossStatus.status, 403);

      // 3. RBAC & host-binding on mutations
      const viewerOrigins = await httpCall({
        socketPath,
        path: '/api/v1/fleet/origins',
        method: 'GET',
        headers: serveHeaders('viewer@example.com'),
      });
      assert.equal(viewerOrigins.status, 403);

      const ownerStatus = await httpCall({
        socketPath,
        path: '/api/v1/status',
        method: 'GET',
        headers: serveHeaders('owner@example.com'),
      });
      assert.equal(ownerStatus.status, 200);
      const token = ownerStatus.json.data.token;
      assert.ok(typeof token === 'string' && token.length > 10);
      // Verify no TrueNAS secret leaked into status payload
      assert.ok(!ownerStatus.text.includes('NeverLeakThisBridgeKey'));

      const wrongHost = await httpCall({
        socketPath,
        path: '/api/v1/fleet/origins',
        method: 'POST',
        headers: {
          ...serveHeaders('owner@example.com', 'https://truenas-scale.tail12345.ts.net:8443'),
          'Content-Type': 'application/json',
          'X-Server-Token': token,
          'X-Homebase-Host': '00000000-0000-4000-8000-000000000000',
        },
      }, JSON.stringify({action: 'add', origin: 'https://mac.tail12345.ts.net:8443'}));
      assert.equal(wrongHost.status, 409);
      assert.equal(wrongHost.json.error.code, 'wrong_host');

      const addOrigin = await httpCall({
        socketPath,
        path: '/api/v1/fleet/origins',
        method: 'POST',
        headers: {
          ...serveHeaders('owner@example.com', 'https://truenas-scale.tail12345.ts.net:8443'),
          'Content-Type': 'application/json',
          'X-Server-Token': token,
          'X-Homebase-Host': bridge.identity.hostId,
        },
      }, JSON.stringify({action: 'add', origin: 'https://mac.tail12345.ts.net:8443'}));
      assert.equal(addOrigin.status, 200);
      assert.ok(addOrigin.json.data.origins.includes('https://mac.tail12345.ts.net:8443'));

      // Operator can invoke opt-in service restart, viewer cannot
      const opRestart = await httpCall({
        socketPath,
        path: '/api/v1/action',
        method: 'POST',
        headers: {
          ...serveHeaders('operator@example.com', 'https://truenas-scale.tail12345.ts.net:8443'),
          'Content-Type': 'application/json',
          'X-Server-Token': token,
          'X-Homebase-Host': bridge.identity.hostId,
        },
      }, JSON.stringify({kind: 'service', id: 'truenas:cifs', action: 'restart'}));
      assert.equal(opRestart.status, 200);

      // Destructive host endpoints stay disabled even for owner
      const machinePost = await httpCall({
        socketPath,
        path: '/api/v1/machine',
        method: 'POST',
        headers: {
          ...serveHeaders('owner@example.com', 'https://truenas-scale.tail12345.ts.net:8443'),
          'Content-Type': 'application/json',
          'X-Server-Token': token,
          'X-Homebase-Host': bridge.identity.hostId,
        },
      }, JSON.stringify({action: 'reboot'}));
      assert.equal(machinePost.status, 400);

      // 4. Independent /fleet page served directly from NAS with tailnet CSP
      const fleetHtml = await httpCall({
        socketPath,
        path: '/fleet',
        method: 'GET',
        headers: serveHeaders('owner@example.com'),
      });
      assert.equal(fleetHtml.status, 200);
      assert.match(fleetHtml.headers['content-security-policy'], /connect-src 'self' https:\/\/\*\.tail12345\.ts\.net:\*/);
      assert.match(fleetHtml.text, /<title>Fleet<\/title>/);

      // 5. Audit log exists with 0600 permissions and no secret leakage
      await bridge.flushAudit();
      const auditPath = path.join(stateDir, 'audit.jsonl');
      const auditStat = await stat(auditPath);
      assert.equal(auditStat.mode & 0o777, 0o600);
      const auditText = await readFile(auditPath, 'utf8');
      assert.ok(auditText.includes('/api/v1/fleet/origins'));
      assert.ok(auditText.includes('/api/v1/action'));
      assert.ok(!auditText.includes('NeverLeakThisBridgeKey'));
    } finally {
      await bridge.close();
    }
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
