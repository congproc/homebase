// Persist the agent's host identity and detect changes to the underlying machine.
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const inflight = new Map();

async function readOrCreateIdentity(stateDir, machineIdPath, now) {
  const file = path.join(stateDir, 'identity.json');
  const raw = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  let stored;
  if (raw !== null) {
    try { stored = JSON.parse(raw); } catch { /* Preserve invalid JSON below. */ }
  }

  const machineId = await readFile(machineIdPath, 'utf8').then(value => value.trim(), () => null);
  const fingerprint = hostId => machineId === null ? null : createHash('sha256').update(`${machineId}:${hostId}`).digest('hex').slice(0, 16);
  if (typeof stored?.hostId === 'string' && uuidV4.test(stored.hostId)) {
    const machine = fingerprint(stored.hostId);
    const warnings = stored.machine != null && machine !== null && stored.machine !== machine ? ['machine-changed'] : [];
    return {hostId: stored.hostId, createdAt: stored.createdAt, warnings};
  }

  const createdAt = now(), hostId = randomUUID();
  if (raw !== null) await rename(file, `${file}.corrupt-${createdAt}`);
  await mkdir(stateDir, {recursive: true, mode: 0o700});
  const tmp = `${file}.tmp-${process.pid}-${hostId}`;
  try {
    await writeFile(tmp, JSON.stringify({version: 1, hostId, createdAt, machine: fingerprint(hostId)}) + '\n', {mode: 0o600});
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, {force: true}).catch(() => {});
    throw error;
  }
  return {hostId, createdAt, warnings: raw === null ? [] : ['regenerated']};
}

export async function loadIdentity({stateDir = path.join(os.homedir(), '.local/state/homebase'), machineIdPath = '/etc/machine-id', hostname = os.hostname(), displayName, now = Date.now} = {}) {
  const dir = path.resolve(stateDir);
  let job = inflight.get(dir);
  if (!job) {
    job = readOrCreateIdentity(dir, machineIdPath, now).finally(() => inflight.delete(dir));
    inflight.set(dir, job);
  }
  const {hostId, createdAt, warnings} = await job;
  const name = typeof displayName === 'string' && displayName.length > 0 && displayName.length <= 64 ? displayName : hostname;
  return {hostId, displayName: name, createdAt, warnings: [...warnings]};
}
