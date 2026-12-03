// Structural and contract invariants for docs/api/openapi.json.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

const OPENAPI_PATH = new URL('../docs/api/openapi.json', import.meta.url);
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];
const ROLES = ['viewer', 'operator', 'owner'];
const ROLE_RANK = {viewer: 0, operator: 1, owner: 2};

const doc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf8'));

function resolvePointer(root, ref) {
  assert.equal(typeof ref, 'string', `Expected $ref to be a string, got ${typeof ref}`);
  assert.ok(ref.startsWith('#/'), `Expected internal JSON pointer $ref, got ${ref}`);
  const parts = ref.slice(2).split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = root;
  for (const part of parts) {
    assert.ok(cur && typeof cur === 'object' && Object.hasOwn(cur, part), `Unresolved $ref ${ref} at segment "${part}"`);
    cur = cur[part];
  }
  return cur;
}

function collectRefs(node, found = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, found);
  } else if (node && typeof node === 'object') {
    if (Object.hasOwn(node, '$ref')) found.push(node.$ref);
    for (const value of Object.values(node)) collectRefs(value, found);
  }
  return found;
}

function allOperations(spec) {
  const ops = [];
  for (const [pathKey, pathItem] of Object.entries(spec.paths || {})) {
    for (const method of HTTP_METHODS) {
      if (pathItem && Object.hasOwn(pathItem, method)) {
        ops.push({path: pathKey, method, op: pathItem[method]});
      }
    }
  }
  return ops;
}

test('OpenAPI document parses with version 3.1.0 and API version 1', () => {
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(doc.info?.version, '1');
  assert.ok(doc.paths && typeof doc.paths === 'object');
  assert.ok(Object.keys(doc.paths).length > 0);
});

test('every path starts with /api/v1/', () => {
  for (const pathKey of Object.keys(doc.paths)) {
    assert.ok(pathKey.startsWith('/api/v1/'), `Path must start with /api/v1/: ${pathKey}`);
  }
});

test('OpenAPI paths and HTTP methods match the v1 router', async () => {
  const {V1_GET, V1_POST} = await import('../server/api-v1.mjs');
  const paths = new Set([...V1_GET, ...V1_POST].map(suffix => `/api/v1/${suffix}`));
  assert.deepEqual(new Set(Object.keys(doc.paths)), paths);

  const methods = new Set([
    ...V1_GET.map(suffix => `get /api/v1/${suffix}`),
    ...V1_POST.map(suffix => `post /api/v1/${suffix}`),
  ]);
  assert.deepEqual(new Set(allOperations(doc).map(({method, path}) => `${method} ${path}`)), methods);
});

test('viewer summary wraps the Summary schema and permits a null disk', () => {
  const operation = doc.paths['/api/v1/summary']?.get;
  assert.ok(operation);
  assert.equal(operation['x-homebase-role'], 'viewer');
  const schema = resolvePointer(doc, operation.responses['200'].content['application/json'].schema.$ref);
  assert.ok(schema.allOf.some(item => item.$ref === '#/components/schemas/Envelope'));
  const dataRef = schema.allOf.find(item => item.properties?.data).properties.data.$ref;
  assert.equal(dataRef, '#/components/schemas/Summary');
  const summary = resolvePointer(doc, dataRef);
  assert.deepEqual(summary.required, ['displayName', 'uptime', 'cpu', 'memory', 'disk']);
  assert.deepEqual(summary.properties.disk.type, ['object', 'null']);
  assert.equal(summary.properties.disk.properties.mount.const, '/');
  for (const status of ['403', '500']) {
    assert.deepEqual(operation.responses[status], doc.paths['/api/v1/identity'].get.responses[status]);
  }
});

test('every operation declares a valid x-homebase-role and a unique operationId', () => {
  const seenIds = new Set();
  const ops = allOperations(doc);
  assert.ok(ops.length > 0);

  for (const {path, method, op} of ops) {
    const label = `${method.toUpperCase()} ${path}`;
    assert.ok(ROLES.includes(op['x-homebase-role']), `${label} has invalid x-homebase-role: ${op['x-homebase-role']}`);
    assert.equal(typeof op.operationId, 'string', `${label} is missing operationId`);
    assert.ok(op.operationId.length > 0, `${label} has empty operationId`);
    assert.ok(!seenIds.has(op.operationId), `Duplicate operationId "${op.operationId}" on ${label}`);
    seenIds.add(op.operationId);

    if (op['x-homebase-role-by-action']) {
      const entries = Object.entries(op['x-homebase-role-by-action']);
      assert.ok(entries.length > 0, `${label} has empty x-homebase-role-by-action`);
      let maxRank = -1;
      for (const [action, role] of entries) {
        assert.ok(ROLES.includes(role), `${label} action "${action}" has invalid role "${role}"`);
        maxRank = Math.max(maxRank, ROLE_RANK[role]);
      }
      assert.equal(ROLE_RANK[op['x-homebase-role']], maxRank, `${label} x-homebase-role must equal max role in x-homebase-role-by-action`);
    }
  }
});

test('every POST operation declares both required security headers and application/json body', () => {
  const posts = allOperations(doc).filter(entry => entry.method === 'post');
  assert.equal(posts.length, 11);

  for (const {path, op} of posts) {
    const resolvedParams = (op.parameters || []).map(p => (p.$ref ? resolvePointer(doc, p.$ref) : p));
    for (const headerName of ['X-Server-Token', 'X-Homebase-Host']) {
      const header = resolvedParams.find(p => p.in === 'header' && p.name === headerName);
      assert.ok(header, `POST ${path} must declare header parameter ${headerName}`);
      assert.equal(header.required, true, `POST ${path} header ${headerName} must be required`);
    }
    assert.ok(op.requestBody?.content?.['application/json'], `POST ${path} must declare application/json requestBody`);
    assert.ok(op.responses?.['409'], `POST ${path} must document 409 wrong_host response`);
    assert.ok(op.responses?.['413'], `POST ${path} must document 413 too_large response`);
    assert.ok(op.responses?.['415'], `POST ${path} must document 415 unsupported_media_type response`);
  }
});

test('every $ref resolves within the document', () => {
  const refs = collectRefs(doc);
  assert.ok(refs.length > 0, 'Expected document to contain $ref links');
  for (const ref of refs) {
    const target = resolvePointer(doc, ref);
    assert.notEqual(target, undefined, `$ref ${ref} resolved to undefined`);
  }
});

test('storage POST x-homebase-role-by-action covers the exact STORAGE_POST action set', () => {
  const storagePost = doc.paths['/api/v1/storage']?.post;
  assert.ok(storagePost, 'Missing POST /api/v1/storage');
  assert.equal(storagePost['x-homebase-role'], 'owner');
  assert.deepEqual(storagePost['x-homebase-role-by-action'], {
    scan: 'operator',
    cancel: 'operator',
    cleanup: 'owner',
    'delete-prepare': 'owner',
    delete: 'owner',
    'delete-prepare-many': 'owner',
    'delete-many': 'owner',
    'trash-restore': 'owner',
    'trash-purge': 'owner',
  });
});

test('update POST x-homebase-role-by-action covers check and apply', () => {
  const updatePost = doc.paths['/api/v1/update']?.post;
  assert.ok(updatePost, 'Missing POST /api/v1/update');
  assert.equal(updatePost['x-homebase-role'], 'owner');
  assert.deepEqual(updatePost['x-homebase-role-by-action'], {
    check: 'operator',
    apply: 'owner',
  });
});

test('core schemas cover envelope, error codes, identity, capabilities, and status keys', () => {
  const schemas = doc.components?.schemas;
  assert.ok(schemas);

  assert.deepEqual(schemas.ErrorCode?.enum, [
    'unauthorized',
    'forbidden',
    'not_found',
    'bad_request',
    'wrong_host',
    'unsupported_media_type',
    'too_large',
    'rate_limited',
    'internal',
  ]);

  assert.deepEqual(schemas.Envelope?.required, ['protocol', 'hostId', 'agentVersion', 'generatedAt', 'data']);
  assert.deepEqual(schemas.ErrorEnvelope?.required, ['protocol', 'hostId', 'error']);
  assert.deepEqual(schemas.ErrorEnvelope?.properties.hostId.type, ['string', 'null']);
  assert.equal(schemas.ErrorEnvelope?.properties.hostId.format, 'uuid');

  // Identity is unenveloped.
  const identitySchemaRef = doc.paths['/api/v1/identity']?.get?.responses?.['200']?.content?.['application/json']?.schema?.$ref;
  assert.equal(identitySchemaRef, '#/components/schemas/Identity');
  assert.deepEqual(schemas.Identity?.required, [
    'hostId',
    'displayName',
    'agentVersion',
    'protocol',
    'platform',
    'capabilities',
    'warnings',
    'time',
  ]);

  // Capabilities features and API enum.
  assert.deepEqual(Object.keys(schemas.FeaturesMap?.properties || {}), ['docker', 'tmux', 'ai', 'traffic', 'energy', 'gpu']);
  assert.deepEqual(schemas.ApiCapability?.enum, [
    'status',
    'metrics',
    'storage',
    'services',
    'ai',
    'power',
    'energy',
    'events',
    'actions',
    'traffic',
    'alerts',
    'update',
  ]);

  // Status top-level keys match collect() + sendStatus().
  const expectedStatusKeys = [
    'at',
    'sleep',
    'hostname',
    'user',
    'platform',
    'cpuModel',
    'cores',
    'cpu',
    'memory',
    'disk',
    'uptime',
    'load',
    'network',
    'history',
    'interfaces',
    'containers',
    'sessions',
    'agents',
    'models',
    'ollamaOnline',
    'processes',
    'gpu',
    'disks',
    'energy',
    'events',
    'features',
    'space',
    'aiLimits',
    'token',
    'version',
    'updateAvailable',
    'alertsUnread',
  ];
  assert.deepEqual(Object.keys(schemas.StatusData?.properties || {}), expectedStatusKeys);
});

test('legacy query parameters are documented on v1 mirror GET routes', () => {
  const paramNames = path => (doc.paths[path]?.get?.parameters || []).filter(p => p.in === 'query').map(p => p.name);
  assert.deepEqual(paramNames('/api/v1/discovery'), ['refresh']);
  assert.deepEqual(paramNames('/api/v1/traffic'), ['site', 'range']);
  assert.deepEqual(paramNames('/api/v1/ai/limits'), ['refresh']);
  assert.deepEqual(paramNames('/api/v1/storage/cleanup'), ['mount', 'refresh']);
  assert.deepEqual(paramNames('/api/v1/storage/item'), ['mount', 'path']);
  assert.deepEqual(paramNames('/api/v1/storage/tree'), ['mount', 'path', 'depth']);
});
