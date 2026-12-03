// Loopback same-UID or Tailscale Serve authorized-login access control.
import {readFile} from 'node:fs/promises';
import {isRole} from './authz.mjs';
import {config} from './config.mjs';
import {crossOriginAllowed} from './cors.mjs';

const defaultLocalHosts = new Set([...new Set([config.port, 5173])].flatMap(p => [`localhost:${p}`, `127.0.0.1:${p}`]));
const defaultLocalOrigins = new Set([...defaultLocalHosts].map(h => 'http://' + h));
const SELF_UID = typeof process.getuid === 'function' ? process.getuid() : -1;

function allowedLocal(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {hosts: defaultLocalHosts, origins: defaultLocalOrigins};
  }
  const hosts = new Set([...new Set([port, 5173])].flatMap(p => [`localhost:${p}`, `127.0.0.1:${p}`]));
  return {hosts, origins: new Set([...hosts].map(h => 'http://' + h))};
}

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

function granted(actor, role) {
  // Keep the existing enumerable identity fields while attaching authorization metadata.
  Object.defineProperty(actor, 'role', {value: role});
  return {allowed: true, actor};
}

export function requestAccess(headers, {
  transport = 'tcp', uid, selfUid = SELF_UID, port, remoteOrigin = config.tailscale.origin, owner = config.tailscale.login,
  roles = config.access.roles, socketPath = config.tailscale.socket, pathname, method, allowedOrigins = config.access.allowedOrigins,
} = {}) {
  const host = headers.host || '', origin = headers.origin;
  const remoteHost = parseRemoteHost(remoteOrigin);
  if (transport === 'tcp') {
    const {hosts: localHosts, origins: localOrigins} = allowedLocal(port);
    if (host === remoteHost) {
      const port = new URL(remoteOrigin).port || '443';
      return {allowed: false, error: `Remote access now uses a private socket. On the server run once: sudo tailscale serve --bg --https=${port} unix:${socketPath}`};
    }
    if (Object.keys(headers).some(name => name.toLowerCase().startsWith('tailscale-'))) return {allowed: false, error: 'Forged identity header'};
    if (!localHosts.has(host)) return {allowed: false, error: 'Unrecognized dashboard host'};
    if (!Number.isInteger(uid) || uid < 0) return {allowed: false, error: 'Unable to verify the connecting user'};
    if (uid === 0 || uid !== selfUid) return {allowed: false, error: 'Only the account running Homebase can use this dashboard'};
    if (origin !== undefined && !localOrigins.has(origin)) return {allowed: false, error: 'Origin denied'};
    return granted({kind: 'local', login: null, transport}, 'owner');
  }
  if (transport === 'serve') {
    const login = headers['tailscale-user-login'];
    const hasLogin = typeof login === 'string' && login.length > 0;
    const deny = error => ({allowed: false, error, ...(hasLogin ? {attemptedLogin: login} : {})});
    // X-Forwarded-Host is trusted only on the private socket because tailscaled overwrites it.
    const forwardedHost = headers['x-forwarded-host'];
    if (!remoteHost || forwardedHost !== remoteHost || forwardedHost.includes(',') || (host !== 'localhost' && host !== remoteHost)) {
      return deny('Unrecognized dashboard host');
    }
    if (!hasLogin) return deny('Access requires your authorized Tailscale account');
    const role = login === owner ? 'owner' : Object.hasOwn(roles, login) ? roles[login] : undefined;
    if (!isRole(role)) return deny('Access requires your authorized Tailscale account');
    if (origin !== undefined && origin !== remoteOrigin && !crossOriginAllowed({method, pathname, origin, allowedOrigins})) return deny('Origin denied');
    return granted({kind: 'tailnet', login, transport}, role);
  }
  return {allowed: false, error: 'Unrecognized dashboard transport'};
}
