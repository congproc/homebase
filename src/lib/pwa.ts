const CACHE_PREFIX = 'homebase-app-';

export function registerServiceWorker(): void {
  const isProd = Boolean((import.meta as {env?: {PROD?: boolean}}).env?.PROD);
  if (!isProd || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const secure = window.isSecureContext || window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
  if (!secure) return;

  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js', {scope: '/'}).catch(() => {
      // Service worker registration is best-effort (e.g. private browsing).
    });
  }, {once: true});
}

export async function measureAssetCacheBytes(): Promise<number> {
  if (typeof caches === 'undefined') return 0;
  try {
    const keys = (await caches.keys()).filter(k => k.startsWith(CACHE_PREFIX));
    let total = 0;
    for (const key of keys) {
      const cache = await caches.open(key);
      const requests = await cache.keys();
      for (const req of requests) {
        const res = await cache.match(req);
        if (!res) continue;
        const headerLen = Number(res.headers.get('content-length'));
        if (Number.isFinite(headerLen) && headerLen > 0) {
          total += headerLen;
        } else {
          const buf = await res.clone().arrayBuffer().catch(() => null);
          if (buf) total += buf.byteLength;
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

export async function isServiceWorkerActive(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    return Boolean(reg?.active);
  } catch {
    return false;
  }
}
