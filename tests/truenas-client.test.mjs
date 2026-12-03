import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createTrueNasClient,
  isMethodAllowed,
  readApiKey,
  sanitizeSecret,
  validateTrueNasUrl,
} from '../server/truenas-client.mjs';

test('validateTrueNasUrl allows https and loopback http, rejecting non-loopback http and credentials', () => {
  assert.deepEqual(validateTrueNasUrl('https://truenas.local:444/'), {
    baseUrl: 'https://truenas.local:444',
    wsUrl: 'wss://truenas.local:444/api/current',
    protocol: 'https:',
  });
  assert.deepEqual(validateTrueNasUrl('http://127.0.0.1:8080'), {
    baseUrl: 'http://127.0.0.1:8080',
    wsUrl: 'ws://127.0.0.1:8080/api/current',
    protocol: 'http:',
  });
  assert.throws(() => validateTrueNasUrl('http://192.168.1.50'), /loopback/i);
  assert.throws(() => validateTrueNasUrl('https://user:pass@truenas.local'), /credentials/i);
  assert.throws(() => validateTrueNasUrl('https://truenas.local/?a=1'), /query/i);
  assert.throws(() => validateTrueNasUrl('ftp://truenas.local'), /https/i);
});

test('sanitizeSecret scrubs raw keys and Bearer tokens', () => {
  const key = '1-SuperSecretTrueNasApiKey9876543210';
  const cleaned = sanitizeSecret(`Auth failed with Bearer ${key} and key=${key}\nnext line`, key);
  assert.ok(!cleaned.includes(key));
  assert.ok(!cleaned.includes('SuperSecret'));
  assert.ok(cleaned.includes('[redacted]'));
  assert.ok(!cleaned.includes('\n'));
});

test('isMethodAllowed enforces strict read-only default and opt-in controls', () => {
  assert.equal(isMethodAllowed('system.info', false), true);
  assert.equal(isMethodAllowed('pool.query', false), true);
  assert.equal(isMethodAllowed('service.restart', false), false);
  assert.equal(isMethodAllowed('app.stop', false), false);
  assert.equal(isMethodAllowed('service.restart', true), true);
  assert.equal(isMethodAllowed('app.start', true), true);
  // Destructive or out-of-scope APIs are always rejected.
  assert.equal(isMethodAllowed('pool.delete', true), false);
  assert.equal(isMethodAllowed('system.reboot', true), false);
  assert.equal(isMethodAllowed('user.query', true), false);
  assert.equal(isMethodAllowed('pool.dataset.delete', true), false);
});

test('readApiKey reads trimmed secret from apiKeyFile', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hb-tn-key-'));
  try {
    const file = path.join(dir, 'api_key');
    await writeFile(file, '  1-TestFileKey1234567890abcdef  \n', {mode: 0o600});
    assert.equal(readApiKey({apiKeyFile: file}), '1-TestFileKey1234567890abcdef');
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('REST v2.0 transport queries allowlisted endpoints, sends Bearer auth, and redacts auth errors', async () => {
  const key = '1-RestSecretKey0123456789abcdef';
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen.push({method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8')});
      if (req.headers.authorization !== `Bearer ${key}`) {
        res.writeHead(401, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({message: `Invalid token ${req.headers.authorization}`}));
        return;
      }
      if (req.url === '/api/v2.0/system/info') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({hostname: 'truenas-scale', version: 'TrueNAS-SCALE-24.10.2', cores: 8, physmem: 34359738368}));
        return;
      }
      if (req.url === '/api/v2.0/service/restart' && req.method === 'POST') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(true));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const {port} = server.address();
  try {
    const client = createTrueNasClient({url: `http://127.0.0.1:${port}`, apiKey: key, transport: 'rest', allowControls: true});
    const info = await client.call('system.info');
    assert.equal(info.hostname, 'truenas-scale');
    assert.equal(client.transport(), 'rest');

    const restarted = await client.call('service.restart', ['cifs']);
    assert.equal(restarted, true);
    assert.equal(seen[1].body, JSON.stringify({service: 'cifs'}));

    await assert.rejects(() => client.call('pool.delete', [1]), /Disallowed TrueNAS API method/);

    const badKey = '1-WrongKeyMustNotLeak999999999999';
    const badClient = createTrueNasClient({url: `http://127.0.0.1:${port}`, apiKey: badKey, transport: 'rest'});
    await assert.rejects(
      () => badClient.call('system.info'),
      err => err.status === 401 && !err.message.includes(badKey),
    );
  } finally {
    await new Promise(r => server.close(r));
  }
});

class MockWebSocket extends EventTarget {
  constructor(handler) {
    super();
    this.readyState = 0;
    this.handler = handler;
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send(raw) {
    const msg = JSON.parse(raw);
    queueMicrotask(() => {
      const reply = this.handler(msg);
      if (reply) {
        this.dispatchEvent(Object.assign(new Event('message'), {data: JSON.stringify(reply)}));
      }
    });
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), {code: 1000}));
  }
}

test('WebSocket JSON-RPC 2.0 transport authenticates via api key and correlates RPC calls', async () => {
  const key = '1-WsSecretKey9876543210fedcba';
  let authed = false;
  const client = createTrueNasClient({
    url: 'https://truenas.local',
    apiKey: key,
    transport: 'ws',
    createWebSocket: () => new MockWebSocket(msg => {
      if (msg.method === 'auth.login_with_api_key') {
        authed = msg.params[0] === key;
        return {jsonrpc: '2.0', id: msg.id, result: authed};
      }
      if (!authed) return {jsonrpc: '2.0', id: msg.id, error: {code: -32000, message: 'Not authenticated'}};
      if (msg.method === 'system.info') {
        return {jsonrpc: '2.0', id: msg.id, result: {hostname: 'truenas-ws', version: 'TrueNAS-SCALE-25.04.1'}};
      }
      return {jsonrpc: '2.0', id: msg.id, error: {code: -32601, message: `Method not found: ${msg.method}`}};
    }),
  });

  const info = await client.call('system.info');
  assert.equal(info.hostname, 'truenas-ws');
  assert.equal(client.transport(), 'ws');
  await assert.rejects(() => client.call('pool.query'), /Method not found/);
  client.close();
});

test('auto transport falls back to REST v2.0 when WebSocket /api/current is unavailable, but surfaces WS auth failures', async () => {
  const key = '1-AutoFallbackKey1234567890abcd';
  const server = http.createServer((req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({hostname: 'truenas-24', version: 'TrueNAS-SCALE-24.04.2'}));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const {port} = server.address();

  try {
    // 1. WS fails to connect -> falls back to REST
    const failingWs = () => {
      const target = new EventTarget();
      target.readyState = 0;
      target.close = () => {};
      queueMicrotask(() => target.dispatchEvent(Object.assign(new Event('error'), {message: '404 Not Found'})));
      return target;
    };
    const client = createTrueNasClient({
      url: `http://127.0.0.1:${port}`,
      apiKey: key,
      transport: 'auto',
      createWebSocket: failingWs,
    });
    const info = await client.call('system.info');
    assert.equal(info.hostname, 'truenas-24');
    assert.equal(client.transport(), 'rest');

    // 2. WS connects but rejects API key -> does not silently mask auth failure
    const authFailClient = createTrueNasClient({
      url: `http://127.0.0.1:${port}`,
      apiKey: key,
      transport: 'auto',
      createWebSocket: () => new MockWebSocket(msg => ({jsonrpc: '2.0', id: msg.id, result: false})),
    });
    await assert.rejects(() => authFailClient.call('system.info'), err => err.code === 'AUTH_FAILED' && !err.message.includes(key));
  } finally {
    await new Promise(r => server.close(r));
  }
});
