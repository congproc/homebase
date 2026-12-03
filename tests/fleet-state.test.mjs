import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REGISTRY_KEY, SNAPSHOT_KEY, REGISTRY_EXPORT_FORMAT, REGISTRY_EXPORT_VERSION,
  POLL_MS, TIMEOUT_MS, STALE_MS, CANT_REACH_HINT,
  normalizeAddress, tailnetSuffix, validateFleetAddress, parseAllowOriginHash, buildAllowLink, parsePairingInput,
  loadRegistry, saveRegistry, addMachine, removeMachine, renameMachine,
  trustMachine, updateMachineEndpoint, exportRegistry, planRegistryImport, applyRegistryImport,
  classify, loadSnapshots, saveSnapshot, clearSnapshot, isStale, diskLevel,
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
  assert.equal(CANT_REACH_HINT, "Check it’s on, running Homebase 2.1 or later, and lists this page in access.allowedOrigins.");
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
  assert.deepEqual(classify(summary('replacement'), machine), {
    state: 'identity-changed', newHostId: 'replacement', newDisplayName: 'Home',
  });
  assert.deepEqual(loadSnapshots(storage), {[machine.hostId]: snapshot});
});

test('classify rejects invalid host IDs before comparing identities', () => {
  for (const hostId of [0, '', 'x'.repeat(129)]) {
    assert.deepEqual(classify(summary(hostId), machine), {state: 'not-compatible'});
  }
  for (const hostId of ['x', 'x'.repeat(128)]) {
    assert.deepEqual(classify(summary(hostId), machine), {
      state: 'identity-changed', newHostId: hostId, newDisplayName: 'Home',
    });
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

test('validateFleetAddress rejects IPs, non-tailnet hosts and other tailnets with specific messages', () => {
  const pageHost = 'cong-home.tail7113f8.ts.net';
  assert.equal(tailnetSuffix(pageHost), 'tail7113f8.ts.net');
  assert.deepEqual(validateFleetAddress('cong-chan-linux.tail7113f8.ts.net:8443', pageHost), {
    ok: true,
    address: 'cong-chan-linux.tail7113f8.ts.net:8443',
  });
  // Short single-label machine names expand using the current tailnet & default port
  assert.deepEqual(validateFleetAddress('cong-chan-linux', pageHost, '8443'), {
    ok: true,
    address: 'cong-chan-linux.tail7113f8.ts.net:8443',
  });
  assert.deepEqual(validateFleetAddress('nas:9443', pageHost, '8443'), {
    ok: true,
    address: 'nas.tail7113f8.ts.net:9443',
  });
  assert.deepEqual(validateFleetAddress('nas', pageHost, '443'), {
    ok: true,
    address: 'nas.tail7113f8.ts.net',
  });
  for (const ip of ['100.64.0.2:8443', '192.168.1.5', '[fd7a:115c:a1e0::1]:8443', '::1']) {
    const res = validateFleetAddress(ip, pageHost);
    assert.equal(res.ok, false, ip);
    assert.match(res.error, /not an IP address/);
  }
  const wrongTailnet = validateFleetAddress('other.tail9999.ts.net:8443', pageHost);
  assert.equal(wrongTailnet.ok, false);
  assert.match(wrongTailnet.error, /tail7113f8\.ts\.net/);

  const nonTailnet = validateFleetAddress('example.com:8443', pageHost);
  assert.equal(nonTailnet.ok, false);
  assert.match(nonTailnet.error, /tail7113f8\.ts\.net/);

  const noPageHost = validateFleetAddress('example.com:8443', null);
  assert.equal(noPageHost.ok, false);
  assert.match(noPageHost.error, /\.ts\.net/);
});

test('parseAllowOriginHash validates same-tailnet HTTPS origins and buildAllowLink encodes cleanly', () => {
  const pageHost = 'cong-chan-linux.tail7113f8.ts.net';
  const hubOrigin = 'https://cong-home.tail7113f8.ts.net:8443';
  const link = buildAllowLink('cong-chan-linux.tail7113f8.ts.net:8443', hubOrigin);
  assert.equal(link, `https://cong-chan-linux.tail7113f8.ts.net:8443/fleet#allow=${encodeURIComponent(hubOrigin)}`);

  const hash = new URL(link).hash;
  assert.deepEqual(parseAllowOriginHash(hash, pageHost), {ok: true, origin: hubOrigin, label: 'cong-home'});
  assert.equal(parseAllowOriginHash('#pair=v=1', pageHost), null);
  assert.equal(parseAllowOriginHash('#allow=https%3A%2F%2Fevil.com', pageHost).ok, false);
  assert.equal(parseAllowOriginHash('#allow=https%3A%2F%2Fother.tail9999.ts.net%3A8443', pageHost).ok, false);
  assert.equal(parseAllowOriginHash('#allow=http%3A%2F%2Fcong-home.tail7113f8.ts.net%3A8443', pageHost).ok, false);
});

test('parsePairingInput parses pairing URLs, fragments and JSON, and ignores plain addresses', () => {
  assert.equal(parsePairingInput('nas.tail7113f8.ts.net:8443'), null);
  assert.equal(parsePairingInput(''), null);

  const hostId = '550e8400-e29b-41d4-a716-446655440000';
  const endpoint = 'https://nas.tail7113f8.ts.net:8443';
  const params = new URLSearchParams({v: '1', endpoint, hostId, name: 'NAS'});
  const fullUrl = `https://cong-home.tail7113f8.ts.net:8443/fleet#pair=${params.toString()}`;
  const expected = {
    ok: true,
    pairing: {protocol: 1, address: 'nas.tail7113f8.ts.net:8443', endpoint, hostId, displayName: 'NAS'},
  };
  assert.deepEqual(parsePairingInput(fullUrl), expected);
  assert.deepEqual(parsePairingInput(`#pair=${params.toString()}`), expected);
  assert.deepEqual(parsePairingInput(JSON.stringify({protocol: 1, endpoint, hostId, displayName: 'NAS', token: 'drop'})), expected);

  assert.equal(parsePairingInput(`#pair=v=2&endpoint=${encodeURIComponent(endpoint)}&hostId=${hostId}&name=NAS`).ok, false);
  assert.equal(parsePairingInput(`#pair=v=1&endpoint=http%3A%2F%2Fnas.ts.net&hostId=${hostId}&name=NAS`).ok, false);
  assert.equal(parsePairingInput('{bad').ok, false);
});

test('trustMachine updates hostId and displayName and rejects duplicate hostIds', () => {
  const m1 = {address: 'a.tail1.ts.net:8443', hostId: 'id-1', displayName: 'Old A', label: 'Lab', addedAt: 1};
  const m2 = {address: 'b.tail1.ts.net:8443', hostId: 'id-2', displayName: 'Box B', label: null, addedAt: 2};

  const ok = trustMachine([m1, m2], m1.address, 'id-3', 'New A', 'self-id');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.machines[0], {...m1, hostId: 'id-3', displayName: 'New A'});

  const dupOther = trustMachine([m1, m2], m1.address, 'id-2', 'Box B', 'self-id');
  assert.equal(dupOther.ok, false);
  assert.match(dupOther.error, /another address/);

  const dupSelf = trustMachine([m1, m2], m1.address, 'self-id', 'Self', 'self-id');
  assert.equal(dupSelf.ok, false);
  assert.match(dupSelf.error, /This machine/);
});

test('updateMachineEndpoint updates address while preserving label and guarding conflicts', () => {
  const m1 = {address: 'a.tail1.ts.net:8443', hostId: 'id-1', displayName: 'A', label: 'My Lab', addedAt: 1};
  const m2 = {address: 'b.tail1.ts.net:8443', hostId: 'id-2', displayName: 'B', label: null, addedAt: 2};

  const moved = updateMachineEndpoint([m1, m2], 'id-1', 'a-new.tail1.ts.net:8443', 'A New');
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.machines[0], {...m1, address: 'a-new.tail1.ts.net:8443', displayName: 'A New', label: 'My Lab'});

  const conflict = updateMachineEndpoint([m1, m2], 'id-1', 'b.tail1.ts.net:8443');
  assert.equal(conflict.ok, false);
});

test('exportRegistry and planRegistryImport transfer allowlisted entries safely and refuse identity conflicts', () => {
  const self = {address: 'hub.tail7113f8.ts.net:8443', hostId: 'id-self', displayName: 'hub', addedAt: 100};
  const m1 = {address: 'a.tail7113f8.ts.net:8443', hostId: 'id-a', displayName: 'A', label: 'Workstation', addedAt: 200};
  const m2 = {address: 'b.tail7113f8.ts.net:8443', hostId: 'id-b', displayName: 'B', label: null, addedAt: 300};

  const exported = exportRegistry([{...m1, token: 'secret'}, m2], {
    preferredOrigin: 'https://hub.tail7113f8.ts.net:8443',
    self,
    exportedAt: '2026-12-03T00:00:00.000Z',
  });
  assert.equal(exported.format, REGISTRY_EXPORT_FORMAT);
  assert.equal(exported.version, REGISTRY_EXPORT_VERSION);
  assert.equal(exported.preferredOrigin, 'https://hub.tail7113f8.ts.net:8443');
  assert.equal(exported.machines.length, 3);
  assert.equal(JSON.stringify(exported).includes('secret'), false);

  // Import onto a machine that already has m1 (unchanged), m2 at a different hostId (conflict!), and id-c moved
  const current = [
    m1,
    {address: 'b.tail7113f8.ts.net:8443', hostId: 'id-b-different', displayName: 'Other B', label: null, addedAt: 50},
    {address: 'old-c.tail7113f8.ts.net:8443', hostId: 'id-c', displayName: 'C', label: 'Keep label', addedAt: 60},
  ];
  const payload = JSON.stringify({
    ...exported,
    machines: [
      ...exported.machines,
      {address: 'new-c.tail7113f8.ts.net:8443', hostId: 'id-c', displayName: 'C', label: null, addedAt: 400},
      {address: 'd.tail7113f8.ts.net:8443', hostId: 'id-d', displayName: 'D', label: null, addedAt: 500},
      {address: 'foreign.tail9999.ts.net:8443', hostId: 'id-f', displayName: 'F', label: null, addedAt: 600},
    ],
  });

  const planned = planRegistryImport(payload, current, {
    selfAddress: self.address,
    selfHostId: self.hostId,
    pageHostname: 'hub.tail7113f8.ts.net',
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.plan.selfEntries.length, 1);
  assert.equal(planned.plan.unchanged.length, 1);
  assert.equal(planned.plan.conflicts.length, 1);
  assert.equal(planned.plan.conflicts[0].address, 'b.tail7113f8.ts.net:8443');
  assert.equal(planned.plan.endpointChanges.length, 1);
  assert.equal(planned.plan.added.length, 1);
  assert.equal(planned.plan.added[0].hostId, 'id-d');
  assert.equal(planned.plan.invalid, 1);

  const applied = applyRegistryImport(current, planned.plan, {includeEndpointChanges: true});
  assert.equal(applied.length, 4);
  // Conflict was NOT overwritten
  assert.equal(applied.find(m => m.address === 'b.tail7113f8.ts.net:8443').hostId, 'id-b-different');
  // Endpoint change preserved label
  assert.equal(applied.find(m => m.hostId === 'id-c').address, 'new-c.tail7113f8.ts.net:8443');
  assert.equal(applied.find(m => m.hostId === 'id-c').label, 'Keep label');
  // New machine added
  assert.equal(applied.find(m => m.hostId === 'id-d').address, 'd.tail7113f8.ts.net:8443');
});
