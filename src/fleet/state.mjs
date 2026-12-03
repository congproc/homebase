export const REGISTRY_KEY = 'homebase.fleet.registry.v1';
export const SNAPSHOT_KEY = 'homebase.fleet.snapshots.v1';
export const REGISTRY_EXPORT_FORMAT = 'homebase.fleet.registry';
export const REGISTRY_EXPORT_VERSION = 1;
export const POLL_MS = 10000;
export const TIMEOUT_MS = 5000;
export const STALE_MS = 60000;
export const CANT_REACH_HINT = 'Check it’s on, running Homebase 2.1 or later, and lists this page in access.allowedOrigins.';

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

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
  if (host.split('.').some(label => !LABEL_RE.test(label))) return null;
  return port === 443 ? host : `${host}:${port}`;
}

export function tailnetSuffix(hostname) {
  if (typeof hostname !== 'string') return null;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  if (labels.length < 4 || labels.at(-2) !== 'ts' || labels.at(-1) !== 'net') return null;
  if (!labels.every(label => LABEL_RE.test(label))) return null;
  return labels.slice(1).join('.');
}

function addressHost(address) {
  const colon = address.lastIndexOf(':');
  return colon === -1 ? address : address.slice(0, colon);
}

export function validateFleetAddress(input, pageHostname = null, defaultPort = null) {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  if (/^\[?[0-9a-f:]+\]?(?::\d+)?$/i.test(trimmed) && (trimmed.match(/:/g)?.length ?? 0) >= 2) {
    return {ok: false, error: 'Enter a Tailscale MagicDNS name (like nas.tail1234.ts.net:8443), not an IP address.'};
  }
  const address = normalizeAddress(trimmed);
  if (!address) {
    return {ok: false, error: 'Enter a machine name or address, like nas or nas.tail1234.ts.net:8443 (no http://, no path).'};
  }
  const host = addressHost(address);
  if (IPV4_RE.test(host)) {
    return {ok: false, error: 'Enter a Tailscale MagicDNS name (like nas.tail1234.ts.net:8443), not an IP address.'};
  }
  const pageTailnet = tailnetSuffix(pageHostname);
  // Expand single-label short names (e.g. "nas" or "nas:9443") onto the current tailnet.
  if (pageTailnet && !host.includes('.') && LABEL_RE.test(host)) {
    const colon = address.lastIndexOf(':');
    const explicitPort = colon === -1 ? null : address.slice(colon + 1);
    const port = explicitPort ?? (defaultPort && defaultPort !== '443' ? String(defaultPort) : null);
    const expanded = port ? `${host}.${pageTailnet}:${port}` : `${host}.${pageTailnet}`;
    return {ok: true, address: expanded};
  }
  const hostTailnet = tailnetSuffix(host);
  if (pageTailnet) {
    if (hostTailnet !== pageTailnet) {
      return {ok: false, error: `This page can only reach machines on ${pageTailnet} (e.g. machine.${pageTailnet}:8443).`};
    }
  } else if (!hostTailnet) {
    return {ok: false, error: 'Enter a Tailscale MagicDNS name ending in .ts.net (e.g. nas.tail1234.ts.net:8443).'};
  }
  return {ok: true, address};
}

export function parseAllowOriginHash(hash, pageHostname = null) {
  if (typeof hash !== 'string' || !hash.startsWith('#allow=')) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(hash.slice('#allow='.length)).trim();
  } catch {
    return {ok: false, error: 'Invalid allow-origin link.'};
  }
  const origin = parseExactHttpsOrigin(decoded);
  if (!origin) return {ok: false, error: 'Allow-origin link must contain an exact HTTPS origin.'};
  const host = new URL(origin).hostname;
  const pageTailnet = tailnetSuffix(pageHostname);
  const originTailnet = tailnetSuffix(host);
  if (pageTailnet && originTailnet !== pageTailnet) {
    return {ok: false, error: `Refused: ${origin} is not on ${pageTailnet}.`};
  }
  if (!originTailnet) {
    return {ok: false, error: 'Refused: allow-origin links only accept Tailscale MagicDNS origins.'};
  }
  return {ok: true, origin, label: host.split('.')[0]};
}

export function buildAllowLink(targetAddress, myOrigin) {
  return `https://${targetAddress}/fleet#allow=${encodeURIComponent(myOrigin)}`;
}

function parseExactHttpsOrigin(value) {
  if (typeof value !== 'string' || value.includes('*') || /\s/.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password) return null;
  return url.origin;
}

export function parsePairingInput(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let protocol;
  let endpoint;
  let hostId;
  let displayName;

  if (trimmed.startsWith('{')) {
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { return {ok: false, error: 'Invalid pairing JSON.'}; }
    if (!isRecord(parsed)) return {ok: false, error: 'Invalid pairing payload.'};
    protocol = Number(parsed.protocol ?? parsed.v);
    endpoint = parsed.endpoint;
    hostId = parsed.hostId;
    displayName = parsed.displayName ?? parsed.name;
  } else {
    let pairQuery = null;
    if (trimmed.startsWith('#pair=')) pairQuery = trimmed.slice('#pair='.length);
    else if (trimmed.startsWith('pair=')) pairQuery = trimmed.slice('pair='.length);
    else if (trimmed.includes('#pair=')) {
      let url;
      try { url = new URL(trimmed); } catch { return {ok: false, error: 'Invalid pairing link.'}; }
      if (url.protocol !== 'https:' || !url.hash.startsWith('#pair=')) return {ok: false, error: 'Invalid pairing link.'};
      pairQuery = url.hash.slice('#pair='.length);
    } else {
      return null;
    }
    const params = new URLSearchParams(pairQuery);
    protocol = Number(params.get('v'));
    endpoint = params.get('endpoint');
    hostId = params.get('hostId');
    displayName = params.get('name');
  }

  if (protocol !== 1) return {ok: false, error: 'Unsupported pairing protocol version.'};
  const validOrigin = parseExactHttpsOrigin(endpoint);
  const address = validOrigin ? normalizeAddress(validOrigin) : null;
  if (!validOrigin || !address) return {ok: false, error: 'Pairing payload has an invalid HTTPS endpoint.'};
  if (!isHostId(hostId)) return {ok: false, error: 'Pairing payload is missing a valid host ID.'};
  const cleanName = typeof displayName === 'string' ? displayName.trim() : '';
  if (!cleanName || !isDisplayName(cleanName)) return {ok: false, error: 'Pairing payload has an invalid display name.'};

  return {
    ok: true,
    pairing: {protocol: 1, address, endpoint: validOrigin, hostId, displayName: cleanName},
  };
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

function sanitizeMachine(entry) {
  if (!isRecord(entry)) return null;
  const {hostId, displayName, label, addedAt} = entry;
  const address = normalizeAddress(entry.address);
  if (address === null || !isHostId(hostId) || !isDisplayName(displayName) || !Number.isFinite(addedAt)) return null;
  if (label !== null && (typeof label !== 'string' || label.length > 64)) return null;
  return {address, hostId, displayName, label, addedAt};
}

function registryEntries(value) {
  if (!Array.isArray(value)) return [];
  const machines = [];
  const addresses = new Set();
  for (const entry of value) {
    const clean = sanitizeMachine(entry);
    if (!clean || addresses.has(clean.address)) continue;
    addresses.add(clean.address);
    machines.push(clean);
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

export function trustMachine(machines, address, newHostId, newDisplayName = null, selfHostId = null) {
  if (!isHostId(newHostId)) return {ok: false, error: 'Invalid host ID.'};
  if (selfHostId !== null && newHostId === selfHostId) {
    return {ok: false, error: 'This host ID already matches This machine.'};
  }
  if (machines.some(saved => saved.address !== address && saved.hostId === newHostId)) {
    return {ok: false, error: 'This host ID is already saved under another address. Remove the duplicate entry first.'};
  }
  const cleanName = typeof newDisplayName === 'string' && newDisplayName.trim() && isDisplayName(newDisplayName.trim())
    ? newDisplayName.trim()
    : null;
  const next = machines.map(saved => saved.address === address
    ? {...saved, hostId: newHostId, ...(cleanName ? {displayName: cleanName} : {})}
    : saved);
  return {ok: true, machines: next};
}

export function updateMachineEndpoint(machines, hostId, newAddress, newDisplayName = null) {
  const normalized = normalizeAddress(newAddress);
  if (!normalized || !isHostId(hostId)) return {ok: false, error: 'Invalid address or host ID.'};
  if (!machines.some(saved => saved.hostId === hostId)) return {ok: false, error: 'Machine not found.'};
  if (machines.some(saved => saved.hostId !== hostId && saved.address === normalized)) {
    return {ok: false, error: 'Another saved machine already uses this address.'};
  }
  const cleanName = typeof newDisplayName === 'string' && newDisplayName.trim() && isDisplayName(newDisplayName.trim())
    ? newDisplayName.trim()
    : null;
  const next = machines.map(saved => saved.hostId === hostId
    ? {...saved, address: normalized, ...(cleanName ? {displayName: cleanName} : {})}
    : saved);
  return {ok: true, machines: next};
}

export function exportRegistry(machines, {preferredOrigin = null, self = null, exportedAt = new Date().toISOString()} = {}) {
  const list = [];
  const seenAddresses = new Set();
  const seenHostIds = new Set();

  const pushClean = entry => {
    const clean = sanitizeMachine(entry);
    if (!clean || seenAddresses.has(clean.address) || seenHostIds.has(clean.hostId)) return;
    seenAddresses.add(clean.address);
    seenHostIds.add(clean.hostId);
    list.push(clean);
  };

  if (self) {
    pushClean({
      address: self.address,
      hostId: self.hostId,
      displayName: self.displayName,
      label: null,
      addedAt: Number.isFinite(self.addedAt) ? self.addedAt : Date.now(),
    });
  }
  for (const machine of machines) pushClean(machine);

  return {
    format: REGISTRY_EXPORT_FORMAT,
    version: REGISTRY_EXPORT_VERSION,
    exportedAt,
    preferredOrigin: parseExactHttpsOrigin(preferredOrigin),
    machines: list,
  };
}

export function planRegistryImport(rawText, currentMachines, {selfAddress = null, selfHostId = null, pageHostname = null} = {}) {
  let parsed;
  try { parsed = JSON.parse(rawText); } catch { return {ok: false, error: 'Not valid JSON.'}; }
  if (!isRecord(parsed) || parsed.format !== REGISTRY_EXPORT_FORMAT) {
    return {ok: false, error: 'Not a Homebase fleet registry export.'};
  }
  if (parsed.version !== REGISTRY_EXPORT_VERSION) {
    return {ok: false, error: `Unsupported registry export version (${String(parsed.version)}).`};
  }
  if (!Array.isArray(parsed.machines)) {
    return {ok: false, error: 'Registry export is missing its machines list.'};
  }

  const normalizedSelf = selfAddress ? normalizeAddress(selfAddress) : null;
  const byAddress = new Map(currentMachines.map(m => [m.address, m]));
  const byHostId = new Map(currentMachines.map(m => [m.hostId, m]));

  const added = [];
  const endpointChanges = [];
  const unchanged = [];
  const selfEntries = [];
  const conflicts = [];
  let invalid = 0;

  const seenImportAddresses = new Set();
  const seenImportHostIds = new Set();

  for (const entry of parsed.machines) {
    const clean = sanitizeMachine(entry);
    if (!clean) { invalid++; continue; }
    const addrCheck = validateFleetAddress(clean.address, pageHostname);
    if (!addrCheck.ok) { invalid++; continue; }

    if (seenImportAddresses.has(clean.address) || seenImportHostIds.has(clean.hostId)) continue;
    seenImportAddresses.add(clean.address);
    seenImportHostIds.add(clean.hostId);

    const sameSelfAddress = normalizedSelf !== null && clean.address === normalizedSelf;
    const sameSelfHost = selfHostId !== null && clean.hostId === selfHostId;
    if (sameSelfAddress && selfHostId !== null && !sameSelfHost) {
      conflicts.push({address: clean.address, existingHostId: selfHostId, importedHostId: clean.hostId, displayName: clean.displayName});
      continue;
    }
    if (sameSelfAddress || sameSelfHost) {
      selfEntries.push(clean);
      continue;
    }

    const existingAtAddress = byAddress.get(clean.address);
    if (existingAtAddress) {
      if (existingAtAddress.hostId === clean.hostId) {
        unchanged.push(clean);
      } else {
        conflicts.push({
          address: clean.address,
          existingHostId: existingAtAddress.hostId,
          importedHostId: clean.hostId,
          displayName: clean.displayName,
        });
      }
      continue;
    }

    const existingHost = byHostId.get(clean.hostId);
    if (existingHost) {
      endpointChanges.push({from: existingHost.address, to: clean.address, machine: clean});
      continue;
    }

    added.push(clean);
  }

  return {
    ok: true,
    plan: {
      preferredOrigin: parseExactHttpsOrigin(parsed.preferredOrigin),
      added,
      endpointChanges,
      unchanged,
      selfEntries,
      conflicts,
      invalid,
    },
  };
}

export function applyRegistryImport(currentMachines, plan, {includeEndpointChanges = true} = {}) {
  let next = [...currentMachines];
  if (includeEndpointChanges) {
    for (const change of plan.endpointChanges) {
      const updated = updateMachineEndpoint(next, change.machine.hostId, change.to, change.machine.displayName);
      if (updated.ok) next = updated.machines;
    }
  }
  for (const machine of plan.added) {
    if (!next.some(saved => saved.address === machine.address || saved.hostId === machine.hostId)) {
      next = [...next, machine];
    }
  }
  return next;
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
    const newDisplayName = isDisplayName(body.data.displayName) && body.data.displayName.trim()
      ? body.data.displayName.trim()
      : null;
    return {state: 'identity-changed', newHostId: body.hostId, newDisplayName};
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
