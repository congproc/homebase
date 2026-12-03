import assert from 'node:assert/strict';
import test from 'node:test';
import {PROTOCOL, apiCapabilities, createV1Router, envelope, errorEnvelope, toLegacy} from '../server/api-v1.mjs';
import {authorize} from '../server/authz.mjs';
import {corsHeaders} from '../server/cors.mjs';

const hostId = '550e8400-e29b-41d4-a716-446655440000';
const identity = {hostId, displayName: 'homeserver', createdAt: 1000, warnings: ['machine-changed']};
const agentVersion = '2.0.0';
const platform = 'Linux 6.8.0-generic';
const time = 1764665000123;
const now = () => time;
const baseApi = ['status', 'metrics', 'storage', 'services', 'power', 'events', 'actions', 'alerts', 'update'];
const postHeaders = {'x-server-token': 'token', 'x-homebase-host': hostId};
const unexpected = () => assert.fail('Unexpected dependency call');

function request(pathname, opts = {}) {
  const url = new URL(pathname, 'http://localhost');
  return {method: 'GET', pathname: url.pathname, url, headers: {}, readBody: unexpected, ...opts};
}

function makeRouter(overrides = {}) {
  return createV1Router({
    identity, agentVersion, platform, now,
    features: () => ({}),
    legacyGet: unexpected,
    statusObject: unexpected,
    legacyPost: unexpected,
    checkToken: headers => headers['x-server-token'] === 'token',
    authorize: () => ({allowed: true}),
    ...overrides,
  });
}

function assertError(response, status, code, message, expectedHost = hostId) {
  assert.deepEqual(response, {status, body: {protocol: 1, hostId: expectedHost, error: {code, message}}});
}

test('protocol is frozen and envelope preserves data with a millisecond timestamp', () => {
  assert.deepEqual(PROTOCOL, {version: 1, min: 1});
  assert.ok(Object.isFrozen(PROTOCOL));
  const data = {items: ['one']};
  const body = envelope({hostId, agentVersion, now}, data);
  assert.deepEqual(body, {protocol: 1, hostId, agentVersion, generatedAt: time, data});
  assert.equal(body.data, data);
});

test('errorEnvelope contains protocol, host ID and structured error', () => {
  assert.deepEqual(errorEnvelope({hostId}, 'bad_request', 'Invalid JSON'), {
    protocol: 1, hostId, error: {code: 'bad_request', message: 'Invalid JSON'},
  });
});

test('toLegacy translates the v1 prefix and preserves nested suffixes', () => {
  assert.equal(toLegacy('/api/v1/status'), '/api/status');
  assert.equal(toLegacy('/api/v1/storage/item'), '/api/storage/item');
  for (const path of ['/api/status', '/api/v10/status', '/api/v2/status', '/api/v1', '/api/v1/']) {
    assert.equal(toLegacy(path), null, path);
  }
});

test('apiCapabilities includes core capabilities and adds only enabled API features', () => {
  assert.deepEqual(apiCapabilities({}), baseApi);
  assert.deepEqual(apiCapabilities({
    ai: {on: true, detected: false}, traffic: {on: false, detected: true}, docker: {on: true},
  }), ['status', 'metrics', 'storage', 'services', 'ai', 'power', 'events', 'actions', 'alerts', 'update']);
  assert.deepEqual(apiCapabilities({energy: {on: true}, traffic: {on: true}}), [
    'status', 'metrics', 'storage', 'services', 'power', 'energy', 'events', 'actions', 'traffic', 'alerts', 'update',
  ]);
});

test('GET identity returns the flat bootstrap document', async () => {
  const router = makeRouter({features: () => ({traffic: {on: true}})});
  assert.deepEqual(await router.handle(request('/api/v1/identity')), {
    status: 200,
    body: {
      hostId, displayName: 'homeserver', agentVersion, protocol: {version: 1, min: 1}, platform,
      capabilities: ['status', 'metrics', 'storage', 'services', 'power', 'events', 'actions', 'traffic', 'alerts', 'update'],
      warnings: ['machine-changed'], time,
    },
  });
});

test('summary returns the viewer summary in the envelope', async () => {
  const data = {
    displayName: 'homeserver',
    uptime: 3600,
    cpu: {percent: 12},
    memory: {percent: 50, used: 512, total: 1024},
    disk: {percent: 25, used: 1024, total: 4096, mount: '/'},
  };
  const router = makeRouter({authorize, summary: async () => data});
  assert.deepEqual(await router.handle(request('/api/v1/summary', {actor: {role: 'viewer'}})), {
    status: 200, body: {protocol: 1, hostId, agentVersion, generatedAt: time, data},
  });
});

test('summary does not collect data when authorization denies access', async t => {
  const summary = t.mock.fn(unexpected);
  const router = makeRouter({authorize, summary});
  assertError(await router.handle(request('/api/v1/summary', {actor: {}})),
    403, 'forbidden', 'This needs the viewer role');
  assert.equal(summary.mock.callCount(), 0);
});

test('discovery enforces viewer role and forwards refresh query param in envelope', async t => {
  const data = {enabled: true, available: true, tailnet: 'tail7113f8.ts.net', candidates: []};
  const discovery = t.mock.fn(async () => data);
  const router = makeRouter({authorize, discovery});
  assertError(await router.handle(request('/api/v1/discovery', {actor: {}})),
    403, 'forbidden', 'This needs the viewer role');
  assert.equal(discovery.mock.callCount(), 0);

  assert.deepEqual(await router.handle(request('/api/v1/discovery?refresh=1', {actor: {role: 'viewer'}})), {
    status: 200, body: {protocol: 1, hostId, agentVersion, generatedAt: time, data},
  });
  assert.deepEqual(discovery.mock.calls[0].arguments, [{refresh: true}]);
});

test('fleet/origins enforces owner role on GET and POST with host binding', async t => {
  const data = {origins: ['https://hub.tail1.ts.net:8443'], endpoint: 'https://a.tail1.ts.net:8443', pairingUrl: null};
  const fleetOrigins = {
    get: t.mock.fn(async () => data),
    post: t.mock.fn(async () => data),
  };
  const router = makeRouter({authorize, fleetOrigins});

  assertError(await router.handle(request('/api/v1/fleet/origins', {actor: {role: 'operator'}})),
    403, 'forbidden', 'This needs the owner role');
  assert.deepEqual(await router.handle(request('/api/v1/fleet/origins', {actor: {role: 'owner'}})), {
    status: 200, body: {protocol: 1, hostId, agentVersion, generatedAt: time, data},
  });

  const postReq = request('/api/v1/fleet/origins', {
    method: 'POST',
    headers: postHeaders,
    actor: {role: 'operator'},
    readBody: async () => ({ok: true, payload: {action: 'add', origin: 'https://hub.tail1.ts.net:8443'}}),
  });
  assertError(await router.handle(postReq), 403, 'forbidden', 'This needs the owner role');
  assert.equal(fleetOrigins.post.mock.callCount(), 0);

  assert.deepEqual(await router.handle({...postReq, actor: {role: 'owner'}}), {
    status: 200, body: {protocol: 1, hostId, agentVersion, generatedAt: time, data},
  });
  assert.equal(fleetOrigins.post.mock.callCount(), 1);
});

test('GET capabilities wraps the latest resolved feature states and API capabilities', async () => {
  let features = {ai: {on: false, detected: false, forced: false, reason: 'No AI agents found'}};
  const router = makeRouter({features: () => features});
  const req = request('/api/v1/capabilities');
  assert.deepEqual(await router.handle(req), {
    status: 200, body: {protocol: 1, hostId, agentVersion, generatedAt: time, data: {features, api: baseApi}},
  });

  features = {ai: {on: true, detected: false, forced: true, reason: 'No AI agents found'}};
  assert.deepEqual((await router.handle(req)).body.data, {features, api: apiCapabilities(features)});
});

test('GET status wraps the status object and preserves the token', async () => {
  const status = {at: 1000, token: 'token', version: agentVersion};
  const router = makeRouter({statusObject: async () => status});
  assert.deepEqual(await router.handle(request('/api/v1/status')), {
    status: 200, body: {protocol: 1, hostId, agentVersion, generatedAt: time, data: status},
  });
});

test('mirror GET calls the legacy route with the original URL and timestamps its result', async () => {
  const req = request('/api/v1/storage/item?mount=%2F&path=%2Ftmp');
  let timestamp = time;
  const data = {path: '/tmp'};
  const router = makeRouter({
    now: () => timestamp,
    legacyGet: async (path, url) => {
      assert.equal(path, '/api/storage/item');
      assert.equal(url, req.url);
      assert.equal(url.searchParams.get('mount'), '/');
      timestamp++;
      return data;
    },
  });
  assert.deepEqual(await router.handle(req), {
    status: 200, body: {protocol: 1, hostId, agentVersion, generatedAt: time + 1, data},
  });
});

test('GET handler failures return 400 bad_request', async () => {
  const router = makeRouter({
    legacyGet: async () => { throw Error('Invalid mount'); },
    statusObject: async () => { throw Error('Snapshot unavailable'); },
  });
  assertError(await router.handle(request('/api/v1/storage/item')), 400, 'bad_request', 'Invalid mount');
  assertError(await router.handle(request('/api/v1/status')), 400, 'bad_request', 'Snapshot unavailable');
});

test('GET authorization receives the actor and protects mirror and bootstrap handlers', async () => {
  const actor = {role: 'viewer'};
  const calls = [];
  const router = makeRouter({
    features: unexpected,
    authorize: (...args) => {
      calls.push(args);
      return {allowed: false, required: 'operator', error: 'This needs the operator role'};
    },
  });
  const paths = ['storage/item', 'status', 'identity', 'capabilities'];
  for (const path of paths) {
    assertError(await router.handle(request(`/api/v1/${path}`, {actor})), 403, 'forbidden', 'This needs the operator role');
  }
  assert.deepEqual(calls, paths.map(path => [actor, 'GET', `/api/${path}`, undefined]));
});

test('unknown paths and unsupported methods return 404 not_found without entering handlers', async () => {
  const router = makeRouter({authorize, checkToken: unexpected});
  const actor = {role: 'owner'};
  for (const req of [
    request('/api/v1/missing', {actor}),
    request('/api/status', {actor}),
    request('/api/v1/', {actor}),
    request('/api/v1/action', {actor}),
    request('/api/v1/status', {actor, method: 'POST'}),
    request('/api/v1/status', {actor, method: 'DELETE'}),
  ]) {
    assertError(await router.handle(req), 404, 'not_found', 'Not found');
  }
});

test('a viewer receives 403 on a known operator route with real authorization', async () => {
  const router = makeRouter({authorize});
  const req = request('/api/v1/storage/trash', {actor: {role: 'viewer'}});
  assertError(await router.handle(req), 403, 'forbidden', 'This needs the operator role');
});

test('missing identity returns 500 internal before dispatch', async () => {
  const router = makeRouter({identity: null, features: unexpected, checkToken: unexpected});
  for (const req of [request('/api/v1/identity'), request('/api/v1/action', {method: 'POST'})]) {
    assertError(await router.handle(req), 500, 'internal', 'Host identity unavailable', null);
  }
});

test('unexpected router failures return 500 internal', async () => {
  const fail = () => { throw Error('Private failure'); };
  const router = makeRouter({features: fail, summary: fail});
  for (const path of ['capabilities', 'summary']) {
    assertError(await router.handle(request(`/api/v1/${path}`)), 500, 'internal', 'Unable to complete request');
  }
});

test('POST requires a valid token before host binding or body reading', async () => {
  const router = makeRouter({authorize: unexpected});
  for (const headers of [{}, {'x-server-token': 'wrong', 'x-homebase-host': 'wrong'}]) {
    assertError(await router.handle(request('/api/v1/power', {method: 'POST', headers})),
      403, 'forbidden', 'Refresh the dashboard and try again');
  }
});

test('POST rejects missing and mismatched host binding before body reading', async () => {
  const router = makeRouter({authorize: unexpected});
  for (const headers of [{'x-server-token': 'token'}, {...postHeaders, 'x-homebase-host': hostId.toUpperCase()}]) {
    assertError(await router.handle(request('/api/v1/power', {method: 'POST', headers})),
      409, 'wrong_host', 'X-Homebase-Host does not match this host');
  }
});

test('POST maps body reader failures to the v1 error envelope', async () => {
  const router = makeRouter({authorize: unexpected});
  for (const [status, code, message] of [
    [415, 'unsupported_media_type', 'Expected application/json'],
    [413, 'too_large', 'Request too large'],
    [400, 'bad_request', 'Invalid JSON'],
  ]) {
    const readBody = async () => ({ok: false, status, code, message});
    const req = request('/api/v1/power', {method: 'POST', headers: postHeaders, readBody});
    assertError(await router.handle(req), status, code, message);
  }
});

test('POST authorizes the parsed payload and forbids dispatch on role denial', async () => {
  const actor = {role: 'operator'};
  const payload = {action: 'delete', id: 'pending-id'};
  const calls = [];
  const router = makeRouter({
    checkToken: () => { calls.push('token'); return true; },
    authorize: (...args) => {
      calls.push(args);
      return {allowed: false, required: 'owner', error: 'This needs the owner role'};
    },
  });
  const readBody = async () => { calls.push('body'); return {ok: true, payload}; };
  const req = request('/api/v1/storage', {method: 'POST', headers: postHeaders, readBody, actor});
  assertError(await router.handle(req), 403, 'forbidden', 'This needs the owner role');
  assert.deepEqual(calls, ['token', 'body', [actor, 'POST', '/api/storage', payload]]);
});

test('POST reads the body after validation and wraps the legacy handler result', async () => {
  const payload = {action: 'check'};
  const data = {job: null};
  const calls = [];
  const router = makeRouter({
    checkToken: headers => {
      assert.equal(headers, postHeaders);
      calls.push('token');
      return true;
    },
    legacyPost: async (path, body) => {
      assert.equal(path, '/api/update');
      assert.equal(body, payload);
      calls.push('handler');
      return data;
    },
  });
  const readBody = async () => { calls.push('body'); return {ok: true, payload}; };
  const req = request('/api/v1/update', {method: 'POST', headers: postHeaders, readBody});
  assert.deepEqual(await router.handle(req), {
    status: 200, body: {protocol: 1, hostId, agentVersion, generatedAt: time, data},
  });
  assert.deepEqual(calls, ['token', 'body', 'handler']);
});

test('POST handler failures return 400 bad_request', async () => {
  const router = makeRouter({legacyPost: async () => { throw Error('Unsupported action'); }});
  const readBody = async () => ({ok: true, payload: {action: 'unknown'}});
  const req = request('/api/v1/update', {method: 'POST', headers: postHeaders, readBody});
  assertError(await router.handle(req), 400, 'bad_request', 'Unsupported action');
});

test('settings dispatches for owners only and uses the standard POST checks and error envelopes', async () => {
  const pathname = '/api/v1/settings';
  const actor = {role: 'owner'};
  const data = {saved: true};
  const router = makeRouter({authorize, settings: {
    get: () => data,
    post: (payload, caller) => {
      assert.equal(caller, actor);
      if (payload.action === 'test-plug') throw Object.assign(Error('Try again in a minute'), {status: 429});
      if (payload.action !== 'save') throw Error('Choose a valid settings action');
      return data;
    },
  }});
  const post = (action, overrides = {}) => request(pathname, {
    method: 'POST', headers: postHeaders, actor,
    readBody: async () => ({ok: true, payload: {action}}), ...overrides,
  });

  assert.deepEqual((await router.handle(request(pathname, {actor}))).body.data, data);
  assert.deepEqual((await router.handle(post('save'))).body.data, data);
  assertError(await router.handle(post('test-plug')), 429, 'rate_limited', 'Try again in a minute');
  assertError(await router.handle(post('unknown')), 400, 'bad_request', 'Choose a valid settings action');
  assertError(await router.handle(post('save', {headers: {}, readBody: unexpected})),
    403, 'forbidden', 'Refresh the dashboard and try again');
  assertError(await router.handle(post('save', {headers: {'x-server-token': 'token'}, readBody: unexpected})),
    409, 'wrong_host', 'X-Homebase-Host does not match this host');
  for (const role of ['viewer', 'operator']) {
    for (const req of [request(pathname, {actor: {role}}), post('save', {actor: {role}}), post('test-plug', {actor: {role}})]) {
      assertError(await router.handle(req), 403, 'forbidden', 'This needs the owner role');
    }
  }
  const origin = 'https://fleet.example.test';
  for (const method of ['OPTIONS', 'GET', 'POST']) {
    assert.equal(corsHeaders({method, pathname, origin, allowedOrigins: [origin]}), null);
  }
});

test('settings answers 404 on hosts without a settings handler (TrueNAS bridge)', async () => {
  const router = makeRouter({authorize});
  assertError(await router.handle(request('/api/v1/settings', {actor: {role: 'owner'}})), 404, 'not_found', 'Settings are not available on this host');
});
