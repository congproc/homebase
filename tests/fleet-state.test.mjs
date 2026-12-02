import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REGISTRY_KEY, SNAPSHOT_KEY, POLL_MS, TIMEOUT_MS, STALE_MS, CANT_REACH_HINT,
  normalizeAddress, loadRegistry, saveRegistry, addMachine, removeMachine,
  renameMachine, classify, loadSnapshots, saveSnapshot, clearSnapshot, isStale,
  diskLevel,
} from '../src/fleet/state.mjs';

function memoryStorage() {
  const items = new Map();
  return {
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
  };
}

const machine = {
  address: 'x.ts.net:8443',
  hostId: 'original',
  displayName: 'Home',
  label: null,
  addedAt: 10,
};
const snapshot = {cpu: 20, memory: 30, disk: null, at: 100};
const data = {
  displayName: 'Home',
  uptime: 500,
  cpu: {percent: 20},
  memory: {percent: 30, used: 3, total: 10},
  disk: null,
};

function summary(hostId, summaryData = data) {
  return {
    ok: true,
    status: 200,
    body: {protocol: 'homebase.v1', hostId, agentVersion: '2.0.0', generatedAt: 100, data: summaryData},
  };
}

test('fleet constants match the polling and storage contract', () => {
  assert.equal(REGISTRY_KEY, 'homebase.fleet.registry.v1');
  assert.equal(SNAPSHOT_KEY, 'homebase.fleet.snapshots.v1');
  assert.equal(POLL_MS, 10000);
  assert.equal(TIMEOUT_MS, 5000);
  assert.equal(STALE_MS, 60000);
  assert.equal(CANT_REACH_HINT, "Check it's on, running Homebase 2.1 or later, and lists this page in access.allowedOrigins.");
});

test('normalizeAddress accepts bare hostnames and HTTPS origins', () => {
  assert.equal(normalizeAddress('Cong-Chan-Linux.tail7113f8.ts.net:8443'), 'cong-chan-linux.tail7113f8.ts.net:8443');
  assert.equal(normalizeAddress('https://x.ts.net:8443/'), 'x.ts.net:8443');
  assert.equal(normalizeAddress('https://X:443'), 'x');
  assert.equal(normalizeAddress('X'), 'x');
  for (const input of ['http://x', 'x.ts.net/api', '', 'a b', 'x/', 'https://x/api',
    'https://x?', 'https://x#', 'https://user@x', 'x:65536', 'x\n']) {
    assert.equal(normalizeAddress(input), null, JSON.stringify(input));
  }
});

test('normalizeAddress canonicalizes hostnames and validates ports', () => {
  for (const [input, expected] of [
    ['x:1', 'x:1'], ['x:65535', 'x:65535'], ['x:08443', 'x:8443'],
    ['x:443', 'x'], ['x.ts.net.', 'x.ts.net'],
  ]) assert.equal(normalizeAddress(input), expected, input);
  for (const input of ['x:0', 'x:00000', 'x..ts.net', 'x.ts.net..']) {
    assert.equal(normalizeAddress(input), null, input);
  }
});

test('loadRegistry survives corrupt storage', () => {
  const storage = memoryStorage();
  for (const value of ['{', '42', '[{"address":1}]', null]) {
    storage.setItem(REGISTRY_KEY, value);
    assert.deepEqual(loadRegistry(storage), []);
  }
  storage.setItem(REGISTRY_KEY, JSON.stringify([null, {...machine, addedAt: '10'}, {...machine, token: 'extra'}]));
  assert.deepEqual(loadRegistry(storage), [machine]);
});

test('loadRegistry skips invalid host IDs and oversized display names', () => {
  const storage = memoryStorage();
  const boundary = {...machine, hostId: 'x'.repeat(128), displayName: 'x'.repeat(64)};
  storage.setItem(REGISTRY_KEY, JSON.stringify([
    {...machine, hostId: 1}, {...machine, hostId: ''}, {...machine, hostId: 'x'.repeat(129)},
    {...machine, displayName: 'x'.repeat(65)}, boundary,
  ]));
  assert.deepEqual(loadRegistry(storage), [boundary]);
});

test('loadRegistry retains addresses saved with older normalization', () => {
  const storage = memoryStorage();
  storage.setItem(REGISTRY_KEY, JSON.stringify([
    {...machine, address: 'x.ts.net.:08443'}, {...machine, hostId: 'duplicate'},
  ]));
  assert.deepEqual(loadRegistry(storage), [machine]);
});

test('addMachine rejects duplicates by address or hostId', () => {
  const machines = [machine];
  assert.throws(() => addMachine(machines, {...machine, hostId: 'different'}), {message: 'Already added'});
  assert.throws(() => addMachine(machines, {...machine, address: 'other.ts.net'}), {message: 'Already added'});
  const other = {...machine, address: 'other.ts.net', hostId: 'different'};
  assert.deepEqual(addMachine(machines, other), [machine, other]);
  assert.deepEqual(machines, [machine]);
});

test('removeMachine and renameMachine update the addressed machine without mutating inputs', () => {
  const other = {...machine, address: 'other.ts.net', hostId: 'different'};
  const machines = Object.freeze([Object.freeze({...machine}), other]);
  assert.deepEqual(renameMachine(machines, machine.address, 'Office'), [{...machine, label: 'Office'}, other]);
  assert.deepEqual(renameMachine([{...machine, label: 'Office'}], machine.address, null), [machine]);
  assert.deepEqual(removeMachine(machines, machine.address), [other]);
  assert.deepEqual(removeMachine(machines, 'missing.ts.net'), machines);
});

test('classify maps results to states', () => {
  assert.deepEqual(classify({ok: false}, machine), {state: 'cant-reach'});
  assert.deepEqual(classify({ok: false, status: 403}, machine), {state: 'not-authorized'});
  for (const status of [404, 500]) {
    assert.deepEqual(classify({ok: false, status}, machine), {state: 'not-compatible'});
  }
  for (const body of [null, {}, {hostId: 'new'}, {hostId: 1, data},
    {hostId: 'new', data: {...data, cpu: {percent: '20'}}},
    {hostId: 'new', data: {...data, memory: null}}]) {
    assert.deepEqual(classify({ok: true, status: 200, body}, machine), {state: 'not-compatible'});
  }
  assert.deepEqual(classify(summary(machine.hostId), machine), {state: 'online', data});
  assert.deepEqual(classify(summary('new'), null), {state: 'online', data});
});

test('identity change blocks data and keeps snapshot', () => {
  const storage = memoryStorage();
  saveSnapshot(storage, machine.hostId, snapshot);
  assert.deepEqual(classify(summary('replacement'), machine), {state: 'identity-changed', newHostId: 'replacement'});
  assert.deepEqual(loadSnapshots(storage), {[machine.hostId]: snapshot});
});

test('classify rejects invalid host IDs before comparing identities', () => {
  for (const hostId of [0, '', 'x'.repeat(129)]) {
    assert.deepEqual(classify(summary(hostId), machine), {state: 'not-compatible'});
  }
  for (const hostId of ['x', 'x'.repeat(128)]) {
    assert.deepEqual(classify(summary(hostId), machine), {state: 'identity-changed', newHostId: hostId});
  }
});

test('isStale only after 60 seconds', () => {
  assert.equal(isStale(0, 60000), false);
  assert.equal(isStale(0, 60001), true);
});

test('diskLevel handles the warning thresholds and missing readings', () => {
  for (const [percent, level] of [[84.9, 'ok'], [85, 'warn'], [94.9, 'warn'], [95, 'critical'], [null, 'ok']]) {
    assert.equal(diskLevel(percent), level);
  }
});

test('registry and snapshots store only allowed fields', () => {
  const storage = memoryStorage();
  saveRegistry(storage, [{...machine, token: 'extra'}]);
  assert.deepEqual(JSON.parse(storage.getItem(REGISTRY_KEY)), [machine]);
  storage.setItem(SNAPSHOT_KEY, JSON.stringify({old: {...snapshot, token: 'extra'}, bad: {cpu: 5}}));
  assert.deepEqual(loadSnapshots(storage), {old: snapshot});
  saveSnapshot(storage, machine.hostId, {...snapshot, displayName: 'extra'});
  assert.deepEqual(JSON.parse(storage.getItem(SNAPSHOT_KEY)), {old: snapshot, [machine.hostId]: snapshot});
  clearSnapshot(storage, 'old');
  assert.deepEqual(loadSnapshots(storage), {[machine.hostId]: snapshot});
});

test('snapshot storage survives corrupt and foreign data', () => {
  const storage = memoryStorage();
  for (const value of ['{', '42', '[]', 'null', null]) {
    storage.setItem(SNAPSHOT_KEY, value);
    assert.deepEqual(loadSnapshots(storage), {});
  }
  saveSnapshot(storage, '__proto__', snapshot);
  assert.ok(Object.hasOwn(loadSnapshots(storage), '__proto__'));
  assert.deepEqual(loadSnapshots(storage).__proto__, snapshot);
  clearSnapshot(storage, '__proto__');
  assert.deepEqual(loadSnapshots(storage), {});
});

test('storage access failures are contained', () => {
  const storage = {
    getItem() { throw new Error('Storage unavailable'); },
    setItem() { throw new Error('Quota exceeded'); },
  };
  assert.deepEqual(loadRegistry(storage), []);
  assert.deepEqual(loadSnapshots(storage), {});
  assert.doesNotThrow(() => saveRegistry(storage, [machine]));
  assert.doesNotThrow(() => saveSnapshot(storage, machine.hostId, snapshot));
  assert.doesNotThrow(() => clearSnapshot(storage, machine.hostId));
});
