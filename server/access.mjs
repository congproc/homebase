// Loopback same-UID or Tailscale Serve authorized-login access control.
import {readFile} from 'node:fs/promises';
import {config} from './config.mjs';

const localHosts = new Set([...new Set([config.port, 5173])].flatMap(p => [`localhost:${p}`, `127.0.0.1:${p}`]));
const localOrigins = new Set([...localHosts].map(h => 'http://' + h));
const SELF_UID = typeof process.getuid === 'function' ? process.getuid() : -1;

export async function peerUid(socket) {
  if (!socket?.remotePort || !socket.localPort) return null;
  const hex = p => ':' + p.toString(16).toUpperCase().padStart(4, '0');
  const client = hex(socket.remotePort), server = hex(socket.localPort);
  const tables = socket.localFamily === 'IPv6' ? ['/proc/net/tcp6', '/proc/net/tcp'] : ['/proc/net/tcp', '/proc/net/tcp6'];
  for (const table of tables) {
    const text = await readFile(table, 'utf8').catch(() => '');
    for (const line of text.split('\n')) {
      if (!line.includes(client) || !line.includes(server)) continue;
      const c = line.trim().split(/\s+/);
      if (c.length > 7 && c[1].endsWith(client) && c[2].endsWith(server)) return Number(c[7]);
    }
  }
  return null;
}

const UID = Symbol('homebase.peerUid');
export const socketUid = socket => (socket[UID] ??= peerUid(socket));

const remoteHostCache = new Map();
function parseRemoteHost(remoteOrigin) {
  if (!remoteOrigin) return undefined;
  if (remoteHostCache.has(remoteOrigin)) return remoteHostCache.get(remoteOrigin);
  let val;
  try { const u = new URL(remoteOrigin); if (u.protocol === 'https:' && u.origin === remoteOrigin && u.hostname.endsWith('.ts.net')) val = u.host; } catch {}
  if (remoteHostCache.size > 32) remoteHostCache.clear();
  remoteHostCache.set(remoteOrigin, val);
  return val;
}

export function requestAccess(headers, {uid, selfUid = SELF_UID, remoteOrigin = config.tailscale.origin, owner = config.tailscale.login} = {}) {
  const host = headers.host || '', origin = headers.origin;
  const remoteHost = parseRemoteHost(remoteOrigin);
  const remote = !!remoteHost && host === remoteHost;
  if (!localHosts.has(host) && !remote) return {allowed: false, error: 'Unrecognized dashboard host'};
  if (!Number.isInteger(uid) || uid < 0) return {allowed: false, error: 'Unable to verify the connecting user'};
  if (remote) {
    if ((uid !== 0 && uid !== selfUid) || !owner || headers['tailscale-user-login'] !== owner) return {allowed: false, error: 'Access requires your authorized Tailscale account'};
  } else if (uid !== selfUid) return {allowed: false, error: 'Only the account running Homebase can use this dashboard'};
  if (origin && !localOrigins.has(origin) && !(remote && origin === remoteOrigin)) return {allowed: false, error: 'Origin denied'};
  return {allowed: true};
}
