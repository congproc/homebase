import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {FLEET_READ_PATHS, corsHeaders, crossOriginAllowed, fleetConnectSrc, parseAllowedOrigins} from '../server/cors.mjs';

const origin = 'https://cong-home.tail7113f8.ts.net:8443';
const identity = '/api/v1/identity';
const summary = '/api/v1/summary';
const request = {method: 'GET', pathname: summary, origin, allowedOrigins: [origin]};
const invalidEntryWarning = 'Homebase: ignoring invalid access.allowedOrigins entry';

test('parseAllowedOrigins keeps exact https origins', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const allowed = parseAllowedOrigins([origin]);
  assert.deepEqual(allowed, [origin]);
  assert.ok(Object.isFrozen(allowed));
  assert.equal(warn.mock.callCount(), 0);
});

test('parseAllowedOrigins drops invalid entries', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const invalid = [
    'https://a.ts.net/',
    'https://a.ts.net/path',
    'http://a.ts.net',
    'https://*.ts.net',
    '',
    42,
    'not a url',
    'HTTPS://A.TS.NET',
  ];
  const allowed = parseAllowedOrigins(invalid);
  assert.deepEqual(allowed, []);
  assert.ok(Object.isFrozen(allowed));
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), invalid.map(() => [invalidEntryWarning]));
});

test('parseAllowedOrigins defaults to a frozen empty array and warns only for malformed config', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const omitted = parseAllowedOrigins(undefined);
  assert.deepEqual(omitted, []);
  assert.ok(Object.isFrozen(omitted));
  assert.equal(warn.mock.callCount(), 0);
  const malformed = parseAllowedOrigins(origin);
  assert.deepEqual(malformed, []);
  assert.ok(Object.isFrozen(malformed));
  assert.equal(warn.mock.callCount(), 1);
});

test('crossOriginAllowed rejects lookalike origins', () => {
  for (const lookalike of [
    'null',
    undefined,
    'https://cong-home.tail7113f8.ts.net:8443/',
    'https://cong-home.tail7113f8.ts.net',
    'http://cong-home.tail7113f8.ts.net:8443',
    'https://COng-home.tail7113f8.ts.net:8443',
    'https://cong-home.tail7113f8.ts.net:8443.evil.com',
  ]) {
    assert.equal(crossOriginAllowed({...request, origin: lookalike}), false, String(lookalike));
  }
  assert.equal(crossOriginAllowed({...request, allowedOrigins: []}), false);
  assert.equal(crossOriginAllowed({...request, allowedOrigins: undefined}), false);
});

test('crossOriginAllowed only covers the fleet read paths and GET/OPTIONS', () => {
  assert.deepEqual(FLEET_READ_PATHS, [identity, summary]);
  assert.ok(Object.isFrozen(FLEET_READ_PATHS));
  for (const pathname of ['/api/v1/status', '/api/v1/discovery', '/api/v1/fleet/origins', '/api/v1/setup', '/api/v1/storage', '/api/status', '/api/v1/summary/x']) {
    assert.equal(crossOriginAllowed({...request, pathname}), false, pathname);
  }
  for (const method of ['POST', 'DELETE']) {
    assert.equal(crossOriginAllowed({...request, method}), false, method);
  }
  for (const pathname of [identity, summary]) {
    for (const method of ['GET', 'OPTIONS']) {
      assert.equal(crossOriginAllowed({...request, pathname, method}), true, method + ' ' + pathname);
    }
  }
});

test('corsHeaders returns only the required headers for allowed requests', () => {
  const get = corsHeaders(request);
  const options = corsHeaders({...request, method: 'OPTIONS'});
  const expected = {'Access-Control-Allow-Origin': origin, 'Vary': 'Origin'};
  assert.deepEqual(get, expected);
  assert.deepEqual(options, {...expected, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '600'});
  for (const headers of [get, options]) {
    assert.equal(Object.hasOwn(headers, 'Access-Control-Allow-Credentials'), false);
  }
  assert.equal(corsHeaders({...request, origin: 'https://example.com'}), null);
});

test('fleetConnectSrc limits the wildcard to the configured tailnet on Serve', () => {
  const serve = {remoteOrigin: origin, transport: 'serve'};
  assert.equal(fleetConnectSrc(serve), "'self' https://*.tail7113f8.ts.net:*");
  assert.equal(fleetConnectSrc({...serve, transport: 'tcp'}), "'self'");
  assert.equal(fleetConnectSrc({...serve, remoteOrigin: undefined}), "'self'");
  assert.equal(fleetConnectSrc({...serve, remoteOrigin: 'https://example.com'}), "'self'");
  assert.equal(fleetConnectSrc({...serve, remoteOrigin: 'not a url'}), "'self'");
  assert.equal(fleetConnectSrc({...serve, remoteOrigin: 'https://cong-home.tail;net.ts.net'}), "'self'");
});

test('fleetConnectSrc requires an exact HTTPS origin with valid node and tailnet labels', () => {
  for (const remoteOrigin of [
    'https://foo.ts.net',
    'https://foo..ts.net',
    'http://a.b.ts.net',
    'https://a.b.ts.net/',
    'https://-a.b.ts.net',
    'https://a.b-.ts.net',
    `https://a.${'b'.repeat(64)}.ts.net`,
  ]) {
    assert.equal(fleetConnectSrc({remoteOrigin, transport: 'serve'}), "'self'", remoteOrigin);
  }
});

test('config loads a frozen allowedOrigins list alongside roles', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-cors-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'config.json');
  const roles = {'fleet-reader@example.test': 'viewer'};
  await writeFile(file, JSON.stringify({access: {roles, allowedOrigins: ['http://a.ts.net', origin]}}));
  const warn = t.mock.method(console, 'warn', () => {});
  const previous = process.env.HOMEBASE_CONFIG;
  process.env.HOMEBASE_CONFIG = file;
  let config;
  try {
    ({config} = await import('../server/config.mjs?cors-fixture'));
  } finally {
    if (previous === undefined) delete process.env.HOMEBASE_CONFIG;
    else process.env.HOMEBASE_CONFIG = previous;
  }
  assert.deepEqual(config.access, {roles, allowedOrigins: [origin]});
  assert.ok(Object.isFrozen(config.access));
  assert.ok(Object.isFrozen(config.access.allowedOrigins));
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[invalidEntryWarning]]);
});
