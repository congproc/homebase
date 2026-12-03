// Restricted TrueNAS SCALE API client supporting JSON-RPC 2.0 WebSocket (/api/current) and REST v2.0 (/api/v2.0).
import http from 'node:http';
import https from 'node:https';
import {readFileSync} from 'node:fs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;

export const READ_METHODS = Object.freeze([
  'system.info',
  'pool.query',
  'disk.query',
  'alert.list',
  'service.query',
  'app.query',
  'chart.release.query',
  'interface.query',
  'reporting.netdata_get_data',
  'reporting.get_data',
]);

export const CONTROL_METHODS = Object.freeze([
  'service.start',
  'service.stop',
  'service.restart',
  'app.start',
  'app.stop',
]);

const READ_SET = new Set(READ_METHODS);
const CONTROL_SET = new Set(CONTROL_METHODS);

const REST_ROUTES = Object.freeze({
  'system.info': {method: 'GET', path: '/api/v2.0/system/info'},
  'pool.query': {method: 'GET', path: '/api/v2.0/pool'},
  'disk.query': {method: 'GET', path: '/api/v2.0/disk'},
  'alert.list': {method: 'GET', path: '/api/v2.0/alert/list'},
  'service.query': {method: 'GET', path: '/api/v2.0/service'},
  'app.query': {method: 'GET', path: '/api/v2.0/app'},
  'chart.release.query': {method: 'GET', path: '/api/v2.0/chart/release'},
  'interface.query': {method: 'GET', path: '/api/v2.0/interface'},
  'reporting.netdata_get_data': {method: 'POST', path: '/api/v2.0/reporting/netdata_get_data', body: params => ({graphs: params[0], reporting_query: params[1]})},
  'reporting.get_data': {method: 'POST', path: '/api/v2.0/reporting/get_data', body: params => ({graphs: params[0], reporting_query: params[1]})},
  'service.start': {method: 'POST', path: '/api/v2.0/service/start', body: params => ({service: params[0]})},
  'service.stop': {method: 'POST', path: '/api/v2.0/service/stop', body: params => ({service: params[0]})},
  'service.restart': {method: 'POST', path: '/api/v2.0/service/restart', body: params => ({service: params[0]})},
  'app.start': {method: 'POST', path: '/api/v2.0/app/start', body: params => ({app_name: params[0]})},
  'app.stop': {method: 'POST', path: '/api/v2.0/app/stop', body: params => ({app_name: params[0]})},
});

export function sanitizeSecret(text, secret) {
  let out = String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (secret && typeof secret === 'string' && secret.length >= 4) {
    out = out.split(secret).join('[redacted]');
  }
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]');
  out = out.replace(/\b\d+-[A-Za-z0-9]{16,}\b/g, '[redacted]');
  return out.slice(0, 240);
}

export function validateTrueNasUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('TrueNAS URL is required');
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('Invalid TrueNAS URL');
  }
  if (url.username || url.password) {
    throw new Error('TrueNAS URL must not embed credentials');
  }
  if (url.search || url.hash) {
    throw new Error('TrueNAS URL must not include query parameters or fragments');
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new Error('Plaintext http:// TrueNAS URL is only allowed for loopback addresses; use https://');
    }
  } else if (url.protocol !== 'https:') {
    throw new Error('TrueNAS URL must use https:// (or http:// on loopback)');
  }
  const baseUrl = url.origin;
  const wsScheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return {baseUrl, wsUrl: `${wsScheme}//${url.host}/api/current`, protocol: url.protocol};
}

export function isMethodAllowed(method, allowControls = false) {
  if (typeof method !== 'string') return false;
  if (READ_SET.has(method)) return true;
  return allowControls === true && CONTROL_SET.has(method);
}

export function readApiKey({apiKey, apiKeyFile} = {}) {
  if (typeof apiKeyFile === 'string' && apiKeyFile.trim()) {
    const value = readFileSync(apiKeyFile.trim(), 'utf8').trim();
    if (!value) throw new Error('TrueNAS API key file is empty');
    return value;
  }
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  throw new Error('TrueNAS API key is required (set apiKeyFile or apiKey)');
}

function makeError(message, extras = {}, secret = '') {
  const err = new Error(sanitizeSecret(message, secret));
  return Object.assign(err, extras);
}

function defaultHttpRequest({url, method, headers, body, ca, signal, timeoutMs}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method,
      headers,
      timeout: timeoutMs,
      ...(parsed.protocol === 'https:' ? {rejectUnauthorized: true, ...(ca ? {ca} : {})} : {}),
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(Object.assign(new Error('TrueNAS response exceeded size limit'), {code: 'RESPONSE_TOO_LARGE'}));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({status: res.statusCode ?? 0, text: Buffer.concat(chunks, size).toString('utf8')});
      });
      res.on('error', reject);
    });

    const onAbort = () => {
      req.destroy(signal?.reason ?? Object.assign(new Error('Request timed out'), {name: 'TimeoutError'}));
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, {once: true});
    }
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('Request timed out'), {name: 'TimeoutError'}));
    });
    req.on('error', err => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      signal?.removeEventListener('abort', onAbort);
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function createWsSession({wsUrl, apiKey, timeoutMs, createWebSocket}) {
  let ws = null;
  let readyPromise = null;
  let nextId = 1;
  const pending = new Map();

  function failAll(err) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function reset(err) {
    const current = ws;
    ws = null;
    readyPromise = null;
    if (err) failAll(err);
    try { current?.close(); } catch {}
  }

  function rawCall(socket, method, params, signal) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(makeError('Request timed out', {name: 'TimeoutError'}, apiKey));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(makeError('Request timed out', {name: 'TimeoutError'}, apiKey));
      }, timeoutMs);
      timer.unref?.();

      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, {once: true});
      }

      pending.set(id, {
        timer,
        resolve: val => { cleanup(); resolve(val); },
        reject: err => { cleanup(); reject(err); },
      });
      try {
        socket.send(JSON.stringify({jsonrpc: '2.0', id, method, params}));
      } catch (err) {
        cleanup();
        reject(makeError(err?.message || 'WebSocket send failed', {code: 'WS_SEND_ERROR'}, apiKey));
      }
    });
  }

  async function ensureReady(signal) {
    if (ws && ws.readyState === 1 && !readyPromise) return ws;
    if (readyPromise) return readyPromise;
    if (typeof createWebSocket !== 'function') {
      throw makeError('WebSocket transport unavailable in this runtime', {code: 'WS_UNAVAILABLE'}, apiKey);
    }

    readyPromise = (async () => {
      const socket = createWebSocket(wsUrl);
      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (ok, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (ok) resolve(val); else reject(val);
        };
        const onAbort = () => {
          try { socket.close(); } catch {}
          finish(false, makeError('WebSocket connection timed out', {name: 'TimeoutError'}, apiKey));
        };
        const timer = setTimeout(onAbort, timeoutMs);
        timer.unref?.();
        if (signal) {
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener('abort', onAbort, {once: true});
        }
        socket.addEventListener('open', () => finish(true), {once: true});
        socket.addEventListener('error', ev => {
          const msg = ev?.message || ev?.error?.message || 'WebSocket connection failed';
          finish(false, makeError(msg, {code: 'WS_CONNECT_ERROR'}, apiKey));
        }, {once: true});
        socket.addEventListener('close', ev => {
          finish(false, makeError(`WebSocket closed (${ev?.code ?? 'closed'})`, {code: 'WS_CONNECT_ERROR'}, apiKey));
        }, {once: true});
      });

      socket.addEventListener('message', ev => {
        let msg;
        try {
          const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object' || !pending.has(msg.id)) return;
        const entry = pending.get(msg.id);
        if (msg.error) {
          const code = msg.error?.data?.errname || msg.error?.code;
          const message = msg.error?.message || msg.error?.data?.reason || 'TrueNAS RPC error';
          entry.reject(makeError(message, {rpcCode: code, status: code === 'EACCES' ? 403 : undefined}, apiKey));
        } else {
          entry.resolve(msg.result);
        }
      });

      socket.addEventListener('close', () => {
        if (ws === socket) reset(makeError('TrueNAS WebSocket disconnected', {code: 'WS_CLOSED'}, apiKey));
      });
      socket.addEventListener('error', () => {
        if (ws === socket) reset(makeError('TrueNAS WebSocket error', {code: 'WS_ERROR'}, apiKey));
      });

      ws = socket;
      const loggedIn = await rawCall(socket, 'auth.login_with_api_key', [apiKey], signal);
      if (loggedIn !== true) {
        reset();
        throw makeError('TrueNAS API key authentication failed', {status: 401, code: 'AUTH_FAILED'}, apiKey);
      }
      return socket;
    })();

    try {
      const socket = await readyPromise;
      readyPromise = null;
      return socket;
    } catch (err) {
      reset();
      throw err;
    }
  }

  return {
    async call(method, params, {signal} = {}) {
      const socket = await ensureReady(signal);
      return rawCall(socket, method, params, signal);
    },
    close() {
      reset(makeError('TrueNAS client closed', {code: 'CLOSED'}, apiKey));
    },
  };
}

export function createTrueNasClient({
  url,
  apiKey,
  apiKeyFile,
  ca,
  caFile,
  transport = 'auto',
  allowControls = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  httpRequest = defaultHttpRequest,
  createWebSocket = typeof globalThis.WebSocket === 'function' ? u => new globalThis.WebSocket(u) : null,
} = {}) {
  const {baseUrl, wsUrl} = validateTrueNasUrl(url);
  const key = readApiKey({apiKey, apiKeyFile});
  const caCert = ca ?? (typeof caFile === 'string' && caFile.trim() ? readFileSync(caFile.trim()) : undefined);
  if (!['auto', 'ws', 'rest'].includes(transport)) {
    throw new Error('TrueNAS transport must be one of: auto, ws, rest');
  }

  const wsSession = createWsSession({wsUrl, apiKey: key, timeoutMs, createWebSocket});
  let resolvedTransport = transport === 'auto' ? null : transport;

  async function callRest(method, params, {signal} = {}) {
    const route = REST_ROUTES[method];
    if (!route) throw makeError(`Unsupported REST method: ${method}`, {code: 'UNSUPPORTED'}, key);
    const bodyObj = route.body ? route.body(params) : undefined;
    const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined;
    const headers = {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
      ...(body !== undefined ? {'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body))} : {}),
    };
    let response;
    try {
      response = await httpRequest({url: `${baseUrl}${route.path}`, method: route.method, headers, body, ca: caCert, signal, timeoutMs});
    } catch (err) {
      throw makeError(err?.message || 'TrueNAS request failed', {name: err?.name, code: err?.code}, key);
    }
    if (response.status === 401 || response.status === 403) {
      throw makeError(`TrueNAS authentication failed (HTTP ${response.status})`, {status: response.status, code: 'AUTH_FAILED'}, key);
    }
    if (response.status < 200 || response.status >= 300) {
      throw makeError(`TrueNAS API returned HTTP ${response.status}`, {status: response.status}, key);
    }
    if (!response.text.trim()) return null;
    try {
      return JSON.parse(response.text);
    } catch {
      throw makeError('TrueNAS API returned invalid JSON', {code: 'INVALID_JSON'}, key);
    }
  }

  async function call(method, params = [], {signal} = {}) {
    if (!isMethodAllowed(method, allowControls)) {
      throw makeError(`Disallowed TrueNAS API method: ${method}`, {status: 403, code: 'DISALLOWED_METHOD'}, key);
    }
    if (!Array.isArray(params)) {
      throw makeError('TrueNAS RPC params must be an array', {status: 400, code: 'BAD_PARAMS'}, key);
    }

    if (resolvedTransport === 'rest') {
      return callRest(method, params, {signal});
    }
    if (resolvedTransport === 'ws') {
      return wsSession.call(method, params, {signal});
    }

    // Auto mode: prefer JSON-RPC 2.0 WebSocket (/api/current), fall back to REST v2.0 if unavailable.
    try {
      const result = await wsSession.call(method, params, {signal});
      resolvedTransport = 'ws';
      return result;
    } catch (err) {
      if (err?.code === 'AUTH_FAILED' || err?.status === 401 || err?.status === 403) throw err;
      const result = await callRest(method, params, {signal});
      resolvedTransport = 'rest';
      return result;
    }
  }

  return {
    call,
    transport: () => resolvedTransport ?? transport,
    allowControls: () => allowControls === true,
    close: () => wsSession.close(),
  };
}
