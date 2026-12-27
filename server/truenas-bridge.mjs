#!/usr/bin/env node
// Standalone NAS-local Homebase bridge for TrueNAS SCALE.
// Serves /api/v1/*, /api/*, /fleet, and the dashboard over loopback TCP and a private Tailscale Serve Unix socket.
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {lstatSync, readFileSync, realpathSync, statSync, unlinkSync} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path, {extname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import {requestAccess, socketUid} from './access.mjs';
import {createV1Router, errorEnvelope} from './api-v1.mjs';
import {createAudit} from './audit.mjs';
import {authorize, isRole} from './authz.mjs';
import {corsHeaders, fleetConnectSrc, parseAllowedOrigins} from './cors.mjs';
import {createFleetOrigins} from './fleet-origins.mjs';
import {loadIdentity} from './identity.mjs';
import {buildPairingPayload, buildPairingUrl, parseHttpsOrigin} from './pair.mjs';
import {encodeQr, renderTerminalQr} from './qr.mjs';
import {listenServeSocket, prepareServeSocket} from './serve-socket.mjs';
import {createTrueNasAdapter} from './truenas-adapter.mjs';
import {createTrueNasClient, sanitizeSecret} from './truenas-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = (() => {
  try { return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; }
  catch { return '0.0.0'; }
})();

const contentSecurityPolicy = connectSrc => `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src ${connectSrc}; manifest-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`;
const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': contentSecurityPolicy("'self'"),
});
const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
});

function parseBool(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (clean === '1' || clean === 'true' || clean === 'yes') return true;
    if (clean === '0' || clean === 'false' || clean === 'no') return false;
  }
  return fallback;
}

function parseRoles(raw, owner) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return Object.freeze({});
  return Object.freeze(Object.fromEntries(Object.entries(raw).filter(([login, role]) => (
    login !== owner && login.length > 0 && login.length <= 254 && isRole(role)
  ))));
}

function defaultSocketPath(stateDir) {
  try {
    if (statSync('/run/homebase').isDirectory()) return '/run/homebase/serve.sock';
  } catch {}
  return path.join(stateDir, 'serve.sock');
}

export function loadTrueNasBridgeConfig({env = process.env, configPath} = {}) {
  const home = os.homedir();
  const resolvedConfigPath = configPath
    || env.HOMEBASE_TRUENAS_CONFIG
    || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'homebase', 'truenas.json');

  let file = {};
  try {
    file = JSON.parse(readFileSync(resolvedConfigPath, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`Homebase TrueNAS: ignoring unreadable config ${resolvedConfigPath}: ${e.message}`);
    }
  }

  const port = Number(env.HOMEBASE_PORT || file.port) || 8788;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Homebase TrueNAS port: ${port}`);
  }

  const stateDir = env.HOMEBASE_STATE_DIR || file.stateDir || path.join(home, '.local/state/homebase-truenas');
  const displayNameRaw = env.HOMEBASE_DISPLAY_NAME || file.displayName || '';
  const displayName = typeof displayNameRaw === 'string' && displayNameRaw.trim().length > 0 && displayNameRaw.trim().length <= 64
    ? displayNameRaw.trim()
    : undefined;

  const owner = env.HOMEBASE_TAILSCALE_LOGIN || file.tailscale?.login || undefined;
  const origin = env.HOMEBASE_TAILSCALE_ORIGIN || file.tailscale?.origin || undefined;
  let socket = env.HOMEBASE_SERVE_SOCKET || file.tailscale?.socket;
  if (socket && (typeof socket !== 'string' || !path.isAbsolute(socket) || socket.includes('\0') || Buffer.byteLength(socket) > 100)) {
    console.error('Homebase TrueNAS: ignoring invalid Tailscale socket path');
    socket = undefined;
  }

  const envOrigins = typeof env.HOMEBASE_ALLOWED_ORIGINS === 'string' && env.HOMEBASE_ALLOWED_ORIGINS.trim()
    ? env.HOMEBASE_ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const fileOrigins = Array.isArray(file.access?.allowedOrigins) ? file.access.allowedOrigins : [];
  const allowedOrigins = parseAllowedOrigins([...new Set([...fileOrigins, ...envOrigins])]);

  const rawTruenas = file.truenas && typeof file.truenas === 'object' ? file.truenas : {};
  const truenas = {
    url: env.TRUENAS_URL || rawTruenas.url || '',
    apiKey: env.TRUENAS_API_KEY || rawTruenas.apiKey || undefined,
    apiKeyFile: env.TRUENAS_API_KEY_FILE || rawTruenas.apiKeyFile || undefined,
    caFile: env.TRUENAS_CA_FILE || rawTruenas.caFile || undefined,
    transport: env.TRUENAS_TRANSPORT || rawTruenas.transport || 'auto',
    allowControls: parseBool(env.TRUENAS_ALLOW_CONTROLS, parseBool(rawTruenas.allowControls, false)),
  };

  return Object.freeze({
    port,
    configPath: resolvedConfigPath,
    stateDir,
    displayName,
    distDir: resolve(ROOT, 'dist'),
    tailscale: Object.freeze({origin, login: owner, socket: socket || defaultSocketPath(stateDir)}),
    access: Object.freeze({roles: parseRoles(file.access?.roles, owner), allowedOrigins}),
    truenas: Object.freeze(truenas),
  });
}

function acceptsGzip(req) {
  return /\bgzip\b/i.test(req?.headers?.['accept-encoding'] || '');
}

function sendJson(res, status, data, req) {
  const buf = Buffer.from(JSON.stringify(data));
  const useGz = buf.length > 1024 && acceptsGzip(req);
  const body = useGz ? gzipSync(buf, {level: 1}) : buf;
  const vary = useGz ? [res.getHeader('Vary'), 'Accept-Encoding'].filter(Boolean).join(', ') : undefined;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
    ...(useGz ? {'Content-Encoding': 'gzip', Vary: vary} : {}),
  });
  res.end(body);
}

async function readJsonBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    return {ok: false, status: 415, code: 'unsupported_media_type', message: 'Expected application/json'};
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > 32768) return {ok: false, status: 413, code: 'too_large', message: 'Request too large'};
    chunks.push(chunk);
  }
  try {
    return {ok: true, payload: JSON.parse(Buffer.concat(chunks, size).toString())};
  } catch {
    return {ok: false, status: 400, code: 'bad_request', message: 'Invalid JSON'};
  }
}

export function createTrueNasBridgeHandler({
  bridgeConfig,
  identity,
  adapter,
  audit,
  fleetOrigins,
  agentVersion = VERSION,
  token = randomBytes(32).toString('hex'),
  resolveUid = socketUid,
  selfUid = typeof process.getuid === 'function' ? process.getuid() : -1,
  now = Date.now,
}) {
  const staticCache = new Map();

  function checkToken(headers) {
    const supplied = Buffer.from(String(headers['x-server-token'] || ''));
    const expected = Buffer.from(token);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  function currentPairingUrl(targetOrigin) {
    const endpoint = bridgeConfig.tailscale.origin ?? null;
    if (!identity || !endpoint) return null;
    try {
      return buildPairingUrl({hostId: identity.hostId, displayName: identity.displayName, endpoint}, targetOrigin ?? fleetOrigins.list()[0] ?? endpoint);
    } catch {
      return null;
    }
  }

  async function serveStatic(res, req, pathname, extraHeaders = {}) {
    const root = bridgeConfig.distDir;
    const file = resolve(root, '.' + decodeURIComponent(pathname));
    if (!file.startsWith(root + '/') && file !== root) return sendJson(res, 403, {error: 'Forbidden'}, req);
    const immutable = pathname.startsWith('/assets/');
    let target = file;
    let entry = staticCache.get(target);
    const t = now();
    if (!entry || (!immutable && t - entry.checkedAt > 2000)) {
      let st = await stat(target).catch(() => null);
      if (!st?.isFile()) {
        target = resolve(root, 'index.html');
        st = await stat(target).catch(() => null);
        if (!st?.isFile()) return sendJson(res, 404, {error: 'Frontend bundle not built'}, req);
      }
      entry = staticCache.get(target);
      if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
        const buf = await readFile(target);
        const gz = buf.length > 1024 ? gzipSync(buf, {level: 6}) : null;
        const etag = `"${createHash('sha1').update(buf).digest('base64url').slice(0, 16)}"`;
        entry = {buf, gz: gz && gz.length < buf.length ? gz : null, etag, mtimeMs: st.mtimeMs, size: st.size, checkedAt: t, mime: MIME[extname(target)] || 'application/octet-stream'};
        staticCache.set(target, entry);
      } else {
        entry.checkedAt = t;
      }
    }
    if (req.headers['if-none-match'] === entry.etag) {
      res.writeHead(304, {...SECURITY_HEADERS, ...extraHeaders, ETag: entry.etag, 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache'});
      res.end();
      return;
    }
    const useGz = entry.gz && acceptsGzip(req);
    const body = useGz ? entry.gz : entry.buf;
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      ...extraHeaders,
      'Content-Type': entry.mime,
      'Content-Length': body.length,
      ETag: entry.etag,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      ...(useGz ? {'Content-Encoding': 'gzip', Vary: 'Accept-Encoding'} : {}),
    });
    res.end(body);
  }

  const GET_ROUTES = {
    '/api/storage': () => adapter.storage(),
    '/api/power': () => adapter.power(),
    '/api/alerts': () => adapter.alerts(),
    '/api/machine': () => ({available: false, reboot: false, poweroff: false, sleep: false, note: 'Power controls are managed directly in TrueNAS SCALE.'}),
    '/api/update': () => ({current: agentVersion, latest: null, available: false, checking: false, canApply: false, note: 'Update the TrueNAS bridge container via TrueNAS Apps or Docker Compose.'}),
    '/api/profile': () => ({available: false, settings: {mode: 'off'}, note: 'Power profiles are not applicable on TrueNAS SCALE.'}),
    '/api/advisor': () => ({available: false, items: []}),
    '/api/desktop': () => ({installed: false, manager: null, running: false, state: 'inactive', bootDefault: 'multi-user', bootsToDesktop: false, sessions: [], memory: null, control: false, setupCommand: ''}),
    '/api/energy': () => ({configured: false}),
    '/api/traffic': () => ({sites: [], ranges: [], current: null}),
    '/api/ai/limits': () => ({enabled: false, updatedAt: null, warnAt: [80, 95], agents: []}),
    '/api/storage/trash': () => ({items: [], totalBytes: 0}),
    '/api/storage/cleanup': () => ({tools: [], candidates: [], growth: [], deletedOpen: [], gap: null, home: ''}),
    '/api/storage/item': () => { throw new Error('File browsing is not supported on the TrueNAS bridge'); },
    '/api/storage/tree': () => { throw new Error('Directory scanning is not supported on the TrueNAS bridge'); },
  };

  async function legacyPost(pathname, payload) {
    if (pathname === '/api/action') return adapter.runAction(payload ?? {});
    throw new Error('This mutation is not supported on the TrueNAS bridge');
  }

  const v1 = createV1Router({
    identity,
    agentVersion,
    platform: () => adapter.platform(),
    features: () => adapter.features(),
    capabilities: () => adapter.capabilities(),
    legacyGet: pathname => {
      const handler = GET_ROUTES[pathname];
      if (!handler) throw new Error('Unsupported endpoint on TrueNAS bridge');
      return handler();
    },
    statusObject: () => adapter.statusObject(token),
    summary: () => adapter.summary(),
    discovery: async () => ({enabled: false, available: false, tailnet: null, candidates: []}),
    fleetOrigins: {
      get: async () => ({origins: fleetOrigins.list(), endpoint: bridgeConfig.tailscale.origin ?? null, pairingUrl: currentPairingUrl()}),
      post: async payload => {
        if (payload?.action === 'add') {
          const {origin, origins} = await fleetOrigins.add(payload.origin);
          adapter.recordEvent(`Fleet origin allowed: ${origin}`);
          return {origins, endpoint: bridgeConfig.tailscale.origin ?? null, pairingUrl: currentPairingUrl(origin)};
        }
        if (payload?.action === 'remove') {
          const {origin, origins} = await fleetOrigins.remove(payload.origin);
          adapter.recordEvent(`Fleet origin removed: ${origin}`);
          return {origins, endpoint: bridgeConfig.tailscale.origin ?? null};
        }
        throw new Error('Unsupported action');
      },
    },
    setup: {
      status: async () => ({
        username: 'truenas-bridge',
        retryAfter: 0,
        power: {installed: false, outdated: [], ready: false},
        tailscale: {
          installed: Boolean(bridgeConfig.tailscale.origin),
          loggedIn: Boolean(bridgeConfig.tailscale.origin && bridgeConfig.tailscale.login),
          host: bridgeConfig.tailscale.origin ? new URL(bridgeConfig.tailscale.origin).host : null,
          login: bridgeConfig.tailscale.login ?? null,
          serveConfigured: Boolean(bridgeConfig.tailscale.origin),
          origin: bridgeConfig.tailscale.origin ?? null,
          port: bridgeConfig.tailscale.origin ? Number(new URL(bridgeConfig.tailscale.origin).port || 443) : 443,
          ready: Boolean(bridgeConfig.tailscale.origin && bridgeConfig.tailscale.login),
          error: null,
        },
        fleet: {origins: fleetOrigins.list(), endpoint: bridgeConfig.tailscale.origin ?? null, pairingUrl: currentPairingUrl()},
      }),
      run: async () => {
        throw new Error('Host setup actions are disabled on the TrueNAS bridge container');
      },
    },
    legacyPost,
    checkToken,
    authorize,
    now,
  });

  const v1Host = {hostId: identity?.hostId ?? null};
  let lastAudit = Promise.resolve();

  const handle = async function handle(req, res, transport, {tcpPort} = {}) {
    const url = URL.parse(req.url, 'http://localhost');
    const pathname = url?.pathname ?? '';
    const {method} = req;
    const allowedOrigins = fleetOrigins.list();
    const cors = transport === 'serve' ? corsHeaders({method, pathname, origin: req.headers.origin, allowedOrigins}) : null;
    if (cors) for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
    const preflight = cors !== null && method === 'OPTIONS';
    const isV1 = pathname.startsWith('/api/v1/');

    let actor;
    let attemptedLogin;
    let payload;
    let auditError;
    const reply = (status, data) => {
      if (status >= 400) auditError = isV1 ? data?.error?.message : data?.error;
      return sendJson(res, status, data, req);
    };
    const readRequestBody = async () => {
      const body = await readJsonBody(req);
      if (body.ok) payload = body.payload;
      return body;
    };

    try {
      const access = requestAccess(req.headers, {
        transport,
        uid: transport === 'tcp' ? await resolveUid(req.socket) : undefined,
        selfUid,
        port: tcpPort ?? bridgeConfig.port,
        pathname,
        method,
        remoteOrigin: bridgeConfig.tailscale.origin,
        owner: bridgeConfig.tailscale.login,
        roles: bridgeConfig.access.roles,
        socketPath: bridgeConfig.tailscale.socket,
        allowedOrigins,
      });
      if (!access.allowed) {
        attemptedLogin = access.attemptedLogin;
        return reply(403, isV1 ? errorEnvelope(v1Host, 'forbidden', access.error) : {error: access.error});
      }
      actor = access.actor;
      if (preflight) return res.writeHead(204, SECURITY_HEADERS).end();

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        if (isV1) {
          const {status, body} = await v1.handle({method, pathname, url, headers: req.headers, readBody: readRequestBody, actor});
          return reply(status, body);
        }

        const get = method === 'GET' && (pathname === '/api/status' || Object.hasOwn(GET_ROUTES, pathname));
        const post = method === 'POST' && pathname === '/api/action';
        if (!get && !post) return reply(404, {error: 'Not found'});
        if (post) {
          if (!checkToken(req.headers)) return reply(403, {error: 'Refresh the dashboard and try again'});
          const body = await readRequestBody();
          if (!body.ok) return reply(body.status, {error: body.message});
        }
        const permission = authorize(actor, method, pathname, payload);
        if (!permission.allowed) return reply(403, {code: 'forbidden', error: permission.error});
        try {
          if (post) return reply(200, await legacyPost(pathname, payload));
          if (pathname === '/api/status') return reply(200, await adapter.statusObject(token));
          return reply(200, await GET_ROUTES[pathname](url));
        } catch (error) {
          return reply(400, {error: sanitizeSecret(error?.message ?? error)});
        }
      }

      if (pathname === '/fleet' || pathname === '/fleet.html') {
        const connectSrc = fleetConnectSrc({remoteOrigin: bridgeConfig.tailscale.origin, transport});
        return await serveStatic(res, req, '/fleet.html', {'Content-Security-Policy': contentSecurityPolicy(connectSrc)});
      }
      await serveStatic(res, req, url.pathname);
    } catch {
      const message = 'Unable to complete request';
      reply(500, isV1 ? errorEnvelope(v1Host, 'internal', message) : {error: message});
    } finally {
      const status = res.statusCode;
      if (!(preflight && status === 204) && (method === 'POST' || status === 403)) {
        lastAudit = audit.record({
          actor: actor ? actor.login ?? 'local' : 'unknown',
          role: actor?.role ?? null,
          attemptedLogin,
          transport,
          method,
          path: pathname,
          payload,
          outcome: status === 403 ? 'denied' : status >= 400 ? 'error' : 'ok',
          error: auditError ?? (status === 403 ? 'Forbidden' : undefined),
        });
      }
    }
  };
  handle.flushAudit = () => lastAudit;
  return handle;
}

export async function startTrueNasBridge({
  bridgeConfig = loadTrueNasBridgeConfig(),
  client: providedClient,
  listenHost = '127.0.0.1',
  listenPort = bridgeConfig.port,
  enableServe = true,
  pollIntervalMs = 15_000,
  now = Date.now,
} = {}) {
  const client = providedClient ?? createTrueNasClient(bridgeConfig.truenas);
  const identity = await loadIdentity({stateDir: bridgeConfig.stateDir, displayName: bridgeConfig.displayName || 'truenas-scale'});
  const audit = createAudit({file: path.join(bridgeConfig.stateDir, 'audit.jsonl'), hostId: identity.hostId, now});
  const fleetOrigins = createFleetOrigins({configPath: bridgeConfig.configPath, initialOrigins: bridgeConfig.access.allowedOrigins});
  const adapter = createTrueNasAdapter({client, displayName: identity.displayName, version: VERSION, now});
  const handle = createTrueNasBridgeHandler({bridgeConfig, identity, adapter, audit, fleetOrigins, agentVersion: VERSION, now});

  await adapter.collect().catch(() => {});
  const pollTimer = pollIntervalMs > 0
    ? setInterval(() => { adapter.collect().catch(() => {}); }, pollIntervalMs)
    : null;
  pollTimer?.unref?.();

  let actualPort = listenPort;
  const tcpServer = http.createServer((req, res) => handle(req, res, 'tcp', {tcpPort: actualPort}));
  await new Promise((resolveListen, rejectListen) => {
    tcpServer.once('error', rejectListen);
    tcpServer.listen(listenPort, listenHost, () => {
      tcpServer.off('error', rejectListen);
      actualPort = tcpServer.address().port;
      resolveListen();
    });
  });

  let serveServer = null;
  let removeSocket = () => {};
  const hasRemote = enableServe && bridgeConfig.tailscale.origin && (bridgeConfig.tailscale.login || Object.keys(bridgeConfig.access.roles).length);
  if (hasRemote) {
    serveServer = http.createServer((req, res) => handle(req, res, 'serve', {tcpPort: actualPort}));
    const socketPath = await prepareServeSocket(bridgeConfig.tailscale.socket);
    await listenServeSocket(serveServer, socketPath);
    const {dev, ino} = lstatSync(socketPath);
    removeSocket = () => {
      try {
        const entry = lstatSync(socketPath);
        if (entry.isSocket() && entry.dev === dev && entry.ino === ino) unlinkSync(socketPath);
      } catch {}
    };
  }

  return {
    identity,
    adapter,
    tcpServer,
    serveServer,
    port: actualPort,
    socketPath: serveServer ? bridgeConfig.tailscale.socket : null,
    flushAudit: () => handle.flushAudit(),
    async close() {
      if (pollTimer) clearInterval(pollTimer);
      await Promise.all([
        new Promise(r => tcpServer.close(() => r())),
        serveServer ? new Promise(r => serveServer.close(() => r())) : Promise.resolve(),
      ]);
      await handle.flushAudit();
      removeSocket();
      client.close?.();
    },
  };
}

async function runPairCommand(argv, bridgeConfig) {
  let fleetOrigin;
  let json = false;
  let urlOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--url-only') urlOnly = true;
    else if (arg === '--fleet-origin') fleetOrigin = argv[++i];
    else if (arg.startsWith('--fleet-origin=')) fleetOrigin = arg.slice('--fleet-origin='.length);
  }
  const endpoint = bridgeConfig.tailscale.origin;
  if (!endpoint) throw new Error('Tailscale origin is not configured (set HOMEBASE_TAILSCALE_ORIGIN or tailscale.origin)');
  const identity = await loadIdentity({stateDir: bridgeConfig.stateDir, displayName: bridgeConfig.displayName || 'truenas-scale'});
  const targetOrigin = fleetOrigin ? parseHttpsOrigin(fleetOrigin) : (bridgeConfig.access.allowedOrigins[0] ?? endpoint);
  const payload = buildPairingPayload({hostId: identity.hostId, displayName: identity.displayName, endpoint});
  const url = buildPairingUrl(payload, targetOrigin);

  if (json) {
    console.log(JSON.stringify({...payload, fleetOrigin: targetOrigin, url}, null, 2));
    return;
  }
  if (urlOnly) {
    console.log(url);
    return;
  }
  console.log(`Homebase TrueNAS pairing · ${payload.displayName}`);
  console.log(`Endpoint: ${payload.endpoint}`);
  console.log(`Host ID:  ${payload.hostId}`);
  console.log('');
  console.log(renderTerminalQr(encodeQr(url)));
  console.log('');
  console.log(`Pairing link: ${url}`);
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  const args = process.argv.slice(2);
  const bridgeConfig = loadTrueNasBridgeConfig();
  if (args.includes('--pair')) {
    runPairCommand(args.filter(a => a !== '--pair'), bridgeConfig).catch(err => {
      console.error(`Homebase TrueNAS pair failed: ${sanitizeSecret(err?.message ?? err)}`);
      process.exit(1);
    });
  } else {
    startTrueNasBridge({bridgeConfig}).then(bridge => {
      console.log(`Homebase TrueNAS bridge: http://127.0.0.1:${bridge.port}`);
      if (bridge.socketPath) console.log(`Homebase TrueNAS Tailscale socket: unix:${bridge.socketPath}`);
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.once(sig, () => {
          bridge.close().finally(() => process.exit(0));
        });
      }
    }).catch(err => {
      console.error(`Homebase TrueNAS bridge failed to start: ${sanitizeSecret(err?.message ?? err)}`);
      process.exit(1);
    });
  }
}
