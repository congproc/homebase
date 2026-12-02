export const REGISTRY_KEY = 'homebase.fleet.registry.v1';
export const SNAPSHOT_KEY = 'homebase.fleet.snapshots.v1';
export const POLL_MS = 10000;
export const TIMEOUT_MS = 5000;
export const STALE_MS = 60000;
export const CANT_REACH_HINT = "Check it’s on, running Homebase 2.1 or later, and lists this page in access.allowedOrigins.";

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isHostId(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128;
}

export function isDisplayName(value) {
  return typeof value === 'string' && value.length <= 64;
}

export function normalizeAddress(input) {
  if (typeof input !== 'string' || /\s/.test(input)) return null;

  const match = /^(https:\/\/)?([a-z0-9.-]+)(?::([0-9]+))?(\/)?$/i.exec(input);
  if (!match) return null;
  const [, scheme, rawHost, rawPort, slash] = match;
  if (slash && !scheme) return null;
  const port = rawPort === undefined ? 443 : Number(rawPort);
  if (port < 1 || port > 65535) return null;

  const host = rawHost.toLowerCase().replace(/\.$/, '');
  if (host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return port === 443 ? host : `${host}:${port}`;
}

function readStorage(storage, key) {
  try {
    return JSON.parse(storage.getItem(key));
  } catch {
    return null;
  }
}

function writeStorage(storage, key, value) {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be unavailable or full.
  }
}

function registryEntries(value) {
  if (!Array.isArray(value)) return [];
  const machines = [];
  const addresses = new Set();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const {hostId, displayName, label, addedAt} = entry;
    const address = normalizeAddress(entry.address);
    if (address === null || addresses.has(address) || !isHostId(hostId) || !isDisplayName(displayName) ||
        (label !== null && typeof label !== 'string') || !Number.isFinite(addedAt)) continue;
    addresses.add(address);
    machines.push({address, hostId, displayName, label, addedAt});
  }
  return machines;
}

export function loadRegistry(storage) {
  return registryEntries(readStorage(storage, REGISTRY_KEY));
}

export function saveRegistry(storage, machines) {
  writeStorage(storage, REGISTRY_KEY, registryEntries(machines));
}

export function addMachine(machines, machine) {
  if (machines.some(saved => saved.address === machine.address || saved.hostId === machine.hostId)) {
    throw new Error('Already added');
  }
  return [...machines, machine];
}

export function removeMachine(machines, address) {
  return machines.filter(machine => machine.address !== address);
}

export function renameMachine(machines, address, label) {
  return machines.map(machine => machine.address === address ? {...machine, label} : machine);
}

export function classify(result, saved) {
  if (result.status === undefined) return {state: 'cant-reach'};
  if (result.status === 403) return {state: 'not-authorized'};
  if (!result.ok || result.status !== 200) return {state: 'not-compatible'};

  const {body} = result;
  if (!isRecord(body) || !isHostId(body.hostId) || !isRecord(body.data) ||
      !Number.isFinite(body.data.cpu?.percent) || !Number.isFinite(body.data.memory?.percent)) {
    return {state: 'not-compatible'};
  }
  if (saved && saved.hostId !== body.hostId) {
    return {state: 'identity-changed', newHostId: body.hostId};
  }
  return {state: 'online', data: body.data};
}

function snapshotValues(value) {
  if (!isRecord(value)) return null;
  const {cpu, memory, disk, at} = value;
  if (!Number.isFinite(cpu) || !Number.isFinite(memory) ||
      (disk !== null && !Number.isFinite(disk)) || !Number.isFinite(at)) return null;
  return {cpu, memory, disk, at};
}

export function loadSnapshots(storage) {
  const value = readStorage(storage, SNAPSHOT_KEY);
  if (!isRecord(value)) return {};

  const entries = [];
  for (const [hostId, entry] of Object.entries(value)) {
    const values = snapshotValues(entry);
    if (values) entries.push([hostId, values]);
  }
  return Object.fromEntries(entries);
}

export function saveSnapshot(storage, hostId, values) {
  const snapshot = snapshotValues(values);
  if (!snapshot) return;
  writeStorage(storage, SNAPSHOT_KEY, {...loadSnapshots(storage), [hostId]: snapshot});
}

export function clearSnapshot(storage, hostId) {
  const snapshots = loadSnapshots(storage);
  delete snapshots[hostId];
  writeStorage(storage, SNAPSHOT_KEY, snapshots);
}

export function isStale(at, now) {
  return now - at > STALE_MS;
}

export function diskLevel(percent) {
  if (percent === null) return 'ok';
  if (percent >= 95) return 'critical';
  if (percent >= 85) return 'warn';
  return 'ok';
}
