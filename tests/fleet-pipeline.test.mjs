import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import http from 'node:http';
import {createServer} from 'node:net';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const peerOrigin = 'https://peer.tail7113f8.ts.net:8443';
const forwardedHost = 'me.tail7113f8.ts.net:8443';
const owner = 'owner@example.com';
const unknown = 'unknown@example.com';
const summaryPath = '/api/v1/summary';

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  assert.notEqual(port, 8787);
  return port;
}

function ignoreMissing(error) {
  if (error.code !== 'ENOENT') throw error;
}

async function waitFor(check, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await check()) return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail(message);
}

async function request(socketPath, path, {method = 'GET', origin, login = owner, headers: extra = {}, body: payload} = {}) {
  const headers = {host: 'localhost', 'x-forwarded-host': forwardedHost, 'tailscale-user-login': login, ...extra};
  if (origin !== undefined) headers.origin = origin;
  const rawBody = payload === undefined ? null : JSON.stringify(payload);
  if (rawBody !== null) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = Buffer.byteLength(rawBody);
  }
  const res = await new Promise((resolve, reject) => {
    const req = http.request({socketPath, path, method, headers, agent: false, signal: AbortSignal.timeout(5000)}, resolve)
      .once('error', reject);
    if (rawBody !== null) req.write(rawBody);
    req.end();
  });
  res.setEncoding('utf8');
  let body = '';
  for await (const chunk of res) body += chunk;
  return {status: res.statusCode, headers: res.headers, body};
}

test('Fleet Glance Serve pipeline enforces access, CORS, audit and CSP', {timeout: 20000}, async t => {
  const home = await mkdtemp('/tmp/hbfp-');
  let child, closed, exited, stderr = '';
  t.after(async () => {
    if (child) {
      if (!exited) child.kill();
      await closed;
    }
    await rm(home, {recursive: true, force: true});
  });

  const runtimeDir = join(home, 'run');
  const socketPath = join(runtimeDir, 's.sock');
  const configPath = join(home, 'config.json');
  await writeFile(configPath, JSON.stringify({
    port: await freePort(),
    updates: {check: false},
    access: {allowedOrigins: [peerOrigin], roles: {'viewer@example.com': 'viewer'}},
  }));
  child = spawn(process.execPath, [fileURLToPath(new URL('../server/index.mjs', import.meta.url))], {
    env: {
      HOME: home,
      XDG_RUNTIME_DIR: runtimeDir,
      HOMEBASE_CONFIG: configPath,
      HOMEBASE_TAILSCALE_ORIGIN: `https://${forwardedHost}`,
      HOMEBASE_TAILSCALE_LOGIN: owner,
      HOMEBASE_SERVE_SOCKET: socketPath,
      // Keep commands invoked by the agent, including sudo, off the host PATH.
      PATH: join(home, 'bin'),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.once('error', error => { stderr += error.message; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  closed = new Promise(resolve => child.once('close', (code, signal) => {
    exited = {code, signal};
    resolve();
  }));
  await waitFor(async () => {
    assert.ok(!exited && !stderr.includes('Tailscale socket unavailable'), `Homebase failed to start: ${stderr}`);
    return (await stat(socketPath).catch(ignoreMissing))?.isSocket();
  }, 'Homebase did not create the fixture Serve socket', 5000);

  const getSummary = await request(socketPath, summaryPath, {origin: peerOrigin});
  assert.equal(getSummary.status, 200);
  assert.equal(getSummary.headers['access-control-allow-origin'], peerOrigin);
  assert.ok(getSummary.headers.vary?.split(',').some(value => value.trim().toLowerCase() === 'origin'));
  assert.equal(getSummary.headers['access-control-allow-credentials'], undefined);
  assert.equal(typeof JSON.parse(getSummary.body).data.cpu.percent, 'number');

  const unknownSummary = await request(socketPath, summaryPath, {origin: peerOrigin, login: unknown});
  assert.equal(unknownSummary.status, 403);
  assert.equal(unknownSummary.headers['access-control-allow-origin'], peerOrigin);

  for (const [method, path, origin] of [
    ['GET', summaryPath, 'https://other.tail7113f8.ts.net:8443'],
    ['GET', '/api/v1/discovery', peerOrigin],
    ['GET', '/api/v1/status', peerOrigin],
    ['POST', '/api/v1/action', peerOrigin],
  ]) {
    const response = await request(socketPath, path, {method, origin});
    assert.equal(response.status, 403, `${method} ${path}`);
    assert.equal(response.headers['access-control-allow-origin'], undefined, `${method} ${path}`);
    assert.equal(JSON.parse(response.body).error.message, 'Origin denied', `${method} ${path}`);
  }

  const sameOriginDiscovery = await request(socketPath, '/api/v1/discovery');
  assert.equal(sameOriginDiscovery.status, 200);
  const discoveryBody = JSON.parse(sameOriginDiscovery.body);
  assert.equal(discoveryBody.data.enabled, true);
  assert.ok(Array.isArray(discoveryBody.data.candidates));

  const preflight = {method: 'OPTIONS', origin: peerOrigin};
  const allowed = await request(socketPath, summaryPath, preflight);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], peerOrigin);
  assert.equal(allowed.headers['access-control-allow-methods'], 'GET');
  assert.equal(allowed.headers['access-control-max-age'], '600');

  const denied = await request(socketPath, summaryPath, {...preflight, login: unknown});
  assert.equal(denied.status, 403);
  assert.equal(denied.headers['access-control-allow-origin'], peerOrigin);
  const auditPath = join(home, '.local/state/homebase/audit.jsonl');
  await waitFor(async () => {
    const audit = await readFile(auditPath, 'utf8').catch(ignoreMissing);
    const preflights = (audit ?? '').split('\n').slice(0, -1).map(line => JSON.parse(line))
      .filter(record => record.method === 'OPTIONS' && record.path === summaryPath);
    const denial = preflights.find(record => record.attemptedLogin === unknown);
    if (!denial) return false;
    assert.equal(denial.transport, 'serve');
    assert.equal(denial.outcome, 'denied');
    assert.equal(preflights.length, 1);
    return true;
  }, 'Denied OPTIONS /api/v1/summary was missing from the audit log', 2000);

  const fleet = await request(socketPath, '/fleet');
  assert.equal(fleet.status, 200);
  assert.match(fleet.headers['content-security-policy'], /connect-src 'self' https:\/\/\*\.tail7113f8\.ts\.net:\*;/);
  const dashboard = await request(socketPath, '/');
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.headers['content-security-policy'], /connect-src 'self';/);

  // Live hot-reload of access.allowedOrigins via owner-only same-origin POST /api/v1/fleet/origins
  const dynamicOrigin = 'https://new-hub.tail7113f8.ts.net:8443';
  const beforeAdd = await request(socketPath, summaryPath, {origin: dynamicOrigin});
  assert.equal(beforeAdd.status, 403);

  const statusRes = await request(socketPath, '/api/v1/status');
  const statusJson = JSON.parse(statusRes.body);
  const {hostId, data: {token}} = statusJson;
  const postHeaders = {'x-server-token': token, 'x-homebase-host': hostId};

  // Viewer cannot read or mutate fleet origins
  const viewerOrigins = await request(socketPath, '/api/v1/fleet/origins', {login: 'viewer@example.com'});
  assert.equal(viewerOrigins.status, 403);

  // Owner adds dynamicOrigin -> takes effect immediately with zero restart
  const addRes = await request(socketPath, '/api/v1/fleet/origins', {
    method: 'POST',
    origin: `https://${forwardedHost}`,
    headers: postHeaders,
    body: {action: 'add', origin: dynamicOrigin},
  });
  assert.equal(addRes.status, 200, addRes.body);
  const addBody = JSON.parse(addRes.body);
  assert.ok(addBody.data.origins.includes(dynamicOrigin));
  assert.ok(addBody.data.pairingUrl.startsWith(`${dynamicOrigin}/fleet#pair=`));

  const afterAdd = await request(socketPath, summaryPath, {origin: dynamicOrigin});
  assert.equal(afterAdd.status, 200);
  assert.equal(afterAdd.headers['access-control-allow-origin'], dynamicOrigin);

  // Removing immediately revokes cross-origin access
  const removeRes = await request(socketPath, '/api/v1/fleet/origins', {
    method: 'POST',
    origin: `https://${forwardedHost}`,
    headers: postHeaders,
    body: {action: 'remove', origin: dynamicOrigin},
  });
  assert.equal(removeRes.status, 200);
  const afterRemove = await request(socketPath, summaryPath, {origin: dynamicOrigin});
  assert.equal(afterRemove.status, 403);
});
