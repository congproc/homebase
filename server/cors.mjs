export const FLEET_READ_PATHS = Object.freeze(['/api/v1/identity', '/api/v1/summary']);

export function parseAllowedOrigins(raw) {
  if (raw === undefined) return Object.freeze([]);
  if (!Array.isArray(raw)) {
    console.warn('Homebase: ignoring invalid access.allowedOrigins config (expected an array)');
    return Object.freeze([]);
  }

  return Object.freeze(raw.filter(entry => {
    if (typeof entry === 'string' && !entry.includes('*')) {
      try {
        const url = new URL(entry);
        if (url.protocol === 'https:' && url.origin === entry) return true;
      } catch {}
    }
    console.warn('Homebase: ignoring invalid access.allowedOrigins entry');
    return false;
  }));
}

export function crossOriginAllowed({method, pathname, origin, allowedOrigins}) {
  return (method === 'GET' || method === 'OPTIONS')
    && FLEET_READ_PATHS.includes(pathname)
    && typeof origin === 'string'
    && Array.isArray(allowedOrigins)
    && allowedOrigins.includes(origin);
}

export function corsHeaders({method, pathname, origin, allowedOrigins}) {
  if (!crossOriginAllowed({method, pathname, origin, allowedOrigins})) return null;
  const headers = {'Access-Control-Allow-Origin': origin, 'Vary': 'Origin'};
  if (method === 'OPTIONS') {
    headers['Access-Control-Allow-Methods'] = 'GET';
    headers['Access-Control-Max-Age'] = '600';
  }
  return headers;
}

export function fleetConnectSrc({remoteOrigin, transport}) {
  const self = "'self'";
  if (transport !== 'serve' || typeof remoteOrigin !== 'string') return self;
  const url = URL.parse(remoteOrigin);
  if (!url || url.protocol !== 'https:' || url.origin !== remoteOrigin) return self;
  const labels = url.hostname.split('.');
  if (labels.length < 4 || labels.at(-2) !== 'ts' || labels.at(-1) !== 'net') return self;
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return self;
  const tailnet = labels.slice(1).join('.');
  return `${self} https://*.${tailnet}:*`;
}
