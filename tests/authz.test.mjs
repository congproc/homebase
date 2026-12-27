import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {toLegacy} from '../server/api-v1.mjs';
import {requestAccess} from '../server/access.mjs';
import {authorize, requiredRole} from '../server/authz.mjs';

const roles = ['viewer', 'operator', 'owner'];
const gets = {
  viewer: ['status', 'power', 'energy', 'profile', 'advisor', 'desktop', 'machine', 'update', 'alerts', 'traffic', 'ai/limits', 'storage', 'identity', 'summary', 'discovery', 'capabilities'],
  operator: ['storage/trash', 'storage/cleanup', 'storage/item', 'storage/tree'],
  owner: ['fleet/origins', 'setup', 'settings'],
};
const posts = {
  operator: ['action', 'alerts', 'traffic/control', 'profile', 'power'],
  owner: ['machine'],
};
const actions = {
  update: {check: 'operator', apply: 'owner'},
  'fleet/origins': {add: 'owner', remove: 'owner'},
  setup: {power: 'owner', tailscale: 'owner'},
  settings: {save: 'owner', 'test-plug': 'owner'},
  storage: {
    scan: 'operator', cancel: 'operator', cleanup: 'owner', 'delete-prepare': 'owner', delete: 'owner',
    'delete-prepare-many': 'owner', 'delete-many': 'owner', 'trash-restore': 'owner', 'trash-purge': 'owner',
  },
};

function assertRole(method, path, required, payload) {
  assert.equal(requiredRole(method, path, payload), required, `${method} ${path}`);
  for (const role of roles) {
    const allowed = required !== null && roles.indexOf(role) >= roles.indexOf(required);
    assert.deepEqual(authorize({role}, method, path, payload), allowed
      ? {allowed, required}
      : {allowed, required, error: required ? `This needs the ${required} role` : 'Not allowed'});
  }
}

test('every API role is enforced for each actor, including destructive storage and machine actions', () => {
  for (const [role, routes] of Object.entries(gets)) {
    for (const route of routes) assertRole('GET', `/api/${route}`, role);
  }
  for (const [role, routes] of Object.entries(posts)) {
    for (const route of routes) assertRole('POST', `/api/${route}`, role);
  }
  for (const [route, entries] of Object.entries(actions)) {
    for (const [action, role] of Object.entries(entries)) assertRole('POST', `/api/${route}`, role, {action});
  }
  assertRole('POST', '/api/action', 'operator', {kind: 'docker', action: 'logs'});
  assertRole('POST', '/api/action', 'operator', {kind: 'tmux', action: 'capture'});
  assertRole('POST', '/api/machine', 'owner', {action: 'poweroff'});
  assertRole('POST', '/api/machine', 'owner', {action: 'sleep'});
});

test('unknown paths, methods, actions and actor roles are denied', () => {
  assertRole('GET', '/api/missing', null);
  assertRole('GET', '/api/v1/status', null);
  assertRole('HEAD', '/api/status', null);
  assertRole('POST', '/api/status', null);
  for (const route of ['storage', 'update']) {
    for (const payload of [undefined, null, {}, {action: 'unknown'}, {action: '__proto__'}, {action: ['check']}]) {
      assertRole('POST', `/api/${route}`, null, payload);
    }
  }
  for (const actor of [null, {}, {role: 'unknown'}, {role: '__proto__'}]) {
    assert.deepEqual(authorize(actor, 'GET', '/api/status'), {allowed: false, required: 'viewer', error: 'This needs the viewer role'});
  }
});

test('authorization agrees with OpenAPI role metadata for every operation', async () => {
  const doc = JSON.parse(await readFile(new URL('../docs/api/openapi.json', import.meta.url), 'utf8'));
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];
  for (const [path, operations] of Object.entries(doc.paths)) {
    for (const method of methods.filter(method => Object.hasOwn(operations, method))) {
      const operation = operations[method];
      const legacyPath = toLegacy(path);
      const expectedRole = operation['x-homebase-role'];
      const declaredActions = operation['x-homebase-role-by-action'];
      if (declaredActions) {
        const actual = Object.fromEntries(Object.keys(declaredActions).map(action => [action, requiredRole(method.toUpperCase(), legacyPath, {action})]));
        assert.deepEqual(actual, declaredActions, path);
        assert.equal(roles[Math.max(...Object.values(actual).map(role => roles.indexOf(role)))], expectedRole, path);
      } else {
        assert.equal(requiredRole(method.toUpperCase(), legacyPath), expectedRole, path);
      }
    }
  }
});

test('config filters invalid roles and Serve resolves configured users with an implicit owner', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-roles-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = join(dir, 'config.json');
  const owner = 'owner@example.com';
  const origin = 'https://server.example.ts.net';
  const longestLogin = 'x'.repeat(254);
  const valid = {'read@example.com': 'viewer', 'ops@example.com': 'operator', 'admin@example.com': 'owner', [longestLogin]: 'viewer'};
  await writeFile(file, JSON.stringify({tailscale: {login: owner, origin}, access: {roles: {
    ...valid, [owner]: 'viewer', '': 'owner', ['x'.repeat(255)]: 'owner', invalid: 'admin', nonString: ['owner'],
  }}}));
  const env = {HOMEBASE_CONFIG: file, HOMEBASE_TAILSCALE_LOGIN: owner};
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const warn = t.mock.method(console, 'warn', () => {});
  let config;
  try {
    Object.assign(process.env, env);
    ({config} = await import('../server/config.mjs?role-fixture'));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const {roles: configured} = config.access;
  assert.deepEqual(configured, valid);
  assert.ok(Object.isFrozen(configured));
  assert.equal(warn.mock.callCount(), 4);
  const access = login => requestAccess({host: 'localhost', 'x-forwarded-host': new URL(origin).host, 'tailscale-user-login': login}, {
    transport: 'serve', remoteOrigin: origin, owner, roles: configured,
  });
  assert.equal(access(owner).actor?.role, 'owner');
  for (const [login, role] of Object.entries(valid)) assert.equal(access(login).actor?.role, role);
  for (const login of ['missing@example.com', 'constructor', null]) assert.equal(access(login).allowed, false);
  const local = requestAccess({host: 'localhost:5173'}, {uid: 1000, selfUid: 1000});
  assert.equal(local.actor?.role, 'owner');
  const remote = requestAccess({host: 'localhost', 'x-forwarded-host': new URL(origin).host, 'tailscale-user-login': 'test@example.com'}, {
    transport: 'serve', remoteOrigin: origin, owner, roles: {'test@example.com': 'operator'},
  });
  assert.equal(remote.actor?.role, 'operator');
});
