// Persistent host identity and recovery tests.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {loadIdentity} from '../server/identity.mjs';

const machineId = '12345678123456781234567812345678';
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'homebase-identity-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const stateDir = path.join(dir, 'state'), machineIdPath = path.join(dir, 'machine-id');
  await writeFile(machineIdPath, `${machineId}\n`);
  return {
    options: {stateDir, machineIdPath, hostname: 'test-host', now: () => 1234},
    identityFile: path.join(stateDir, 'identity.json'),
  };
}

test('creates and reloads a private identity without storing the raw machine ID', async t => {
  const {options, identityFile} = await fixture(t);
  const identity = await loadIdentity(options);
  assert.match(identity.hostId, uuidV4);
  assert.deepEqual(identity, {hostId: identity.hostId, displayName: 'test-host', createdAt: 1234, warnings: []});
  assert.deepEqual(await loadIdentity({...options, now: () => 5678}), identity);

  const raw = await readFile(identityFile, 'utf8');
  assert.ok(!raw.includes(machineId));
  const machine = createHash('sha256').update(`${machineId}:${identity.hostId}`).digest('hex').slice(0, 16);
  assert.deepEqual(JSON.parse(raw), {version: 1, hostId: identity.hostId, createdAt: 1234, machine});
  assert.equal((await stat(identityFile)).mode & 0o777, 0o600);
  assert.equal((await stat(options.stateDir)).mode & 0o777, 0o700);
});

test('reports a changed machine ID while preserving the persisted identity', async t => {
  const {options, identityFile} = await fixture(t);
  const identity = await loadIdentity(options);
  const stored = await readFile(identityFile, 'utf8');
  await writeFile(options.machineIdPath, '87654321876543218765432187654321\n');
  assert.deepEqual(await loadIdentity(options), {...identity, warnings: ['machine-changed']});
  assert.equal(await readFile(identityFile, 'utf8'), stored);
  await rm(options.machineIdPath);
  assert.deepEqual(await loadIdentity(options), identity);
});

test('stores a null machine when unavailable and preserves it if the machine ID becomes readable', async t => {
  const {options, identityFile} = await fixture(t);
  await rm(options.machineIdPath);
  const identity = await loadIdentity(options);
  assert.deepEqual(identity.warnings, []);
  const stored = await readFile(identityFile, 'utf8');
  assert.equal(JSON.parse(stored).machine, null);
  await writeFile(options.machineIdPath, machineId);
  assert.deepEqual(await loadIdentity(options), identity);
  assert.equal(await readFile(identityFile, 'utf8'), stored);
});

for (const [label, contents] of [
  ['invalid JSON', '{'],
  ['invalid UUID', JSON.stringify({version: 1, hostId: '12345678-1234-1234-8234-123456789abc', createdAt: 1, machine: null})],
]) {
  test(`preserves and regenerates an identity file with ${label}`, async t => {
    const {options, identityFile} = await fixture(t);
    await mkdir(options.stateDir);
    await writeFile(identityFile, contents);
    const identity = await loadIdentity(options);
    assert.match(identity.hostId, uuidV4);
    assert.equal(identity.createdAt, 1234);
    assert.deepEqual(identity.warnings, ['regenerated']);
    assert.equal(await readFile(`${identityFile}.corrupt-1234`, 'utf8'), contents);
    assert.deepEqual(await loadIdentity(options), {...identity, warnings: []});
  });
}

test('propagates identity read errors other than ENOENT', async t => {
  const {options, identityFile} = await fixture(t);
  await mkdir(identityFile, {recursive: true});
  await assert.rejects(loadIdentity(options), {code: 'EISDIR'});
  assert.deepEqual(await readdir(options.stateDir), ['identity.json']);
  await rm(identityFile, {recursive: true});
  assert.match((await loadIdentity(options)).hostId, uuidV4);
});

test('concurrent first loads share one host ID and retain per-call display names', async t => {
  const {options, identityFile} = await fixture(t);
  const displayNames = Array.from({length: 12}, (_, index) => `Host ${index}`);
  const identities = await Promise.all(displayNames.map(displayName => loadIdentity({...options, displayName})));
  const {hostId} = JSON.parse(await readFile(identityFile, 'utf8'));
  assert.deepEqual(identities.map(identity => identity.hostId), displayNames.map(() => hostId));
  assert.deepEqual(identities.map(identity => identity.displayName), displayNames);
});

test('uses a non-empty display name of at most 64 characters or falls back to the hostname', async t => {
  const {options} = await fixture(t);
  for (const displayName of ['Living room', 'x'.repeat(64)]) {
    assert.equal((await loadIdentity({...options, displayName})).displayName, displayName);
  }
  for (const displayName of [undefined, null, 123, '', 'x'.repeat(65)]) {
    assert.equal((await loadIdentity({...options, displayName})).displayName, 'test-host');
  }
});
