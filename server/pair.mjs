import {PROTOCOL} from './api-v1.mjs';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function parseHttpsOrigin(value) {
  if (typeof value !== 'string' || value.includes('*') || /\s/.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.origin !== value) return null;
  if (url.username || url.password) return null;
  return url.origin;
}

export function buildPairingPayload({hostId, displayName, endpoint, protocol = PROTOCOL.version}) {
  if (protocol !== PROTOCOL.version) throw new Error(`Unsupported protocol version: ${protocol}`);
  if (typeof hostId !== 'string' || !UUID_V4.test(hostId)) throw new Error('Invalid host identity');
  const name = typeof displayName === 'string' ? displayName.trim() : '';
  if (!name || name.length > 64) throw new Error('Invalid display name');
  const origin = parseHttpsOrigin(endpoint);
  if (!origin) throw new Error('Pairing requires an exact HTTPS endpoint (configure tailscale.origin first)');
  return Object.freeze({protocol, hostId, displayName: name, endpoint: origin});
}

export function buildPairingUrl(payload, fleetOrigin) {
  const valid = buildPairingPayload(payload);
  const target = fleetOrigin === undefined ? valid.endpoint : parseHttpsOrigin(fleetOrigin);
  if (!target) throw new Error('Invalid fleet origin (expected exact https://host[:port])');
  const params = new URLSearchParams({
    v: String(valid.protocol),
    endpoint: valid.endpoint,
    hostId: valid.hostId,
    name: valid.displayName,
  });
  return `${target}/fleet#pair=${params.toString()}`;
}
