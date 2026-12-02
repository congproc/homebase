import {execFile} from 'node:child_process';

const MAX_CANDIDATES = 32;
const CACHE_TTL_MS = 15_000;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MOBILE_OS = new Set(['ios', 'android']);

function defaultExecTailscale() {
  return new Promise(resolve => {
    execFile('tailscale', ['status', '--json'], {timeout: 6000, maxBuffer: 4 * 1024 * 1024}, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

export function tailnetSuffixFromDns(dnsName) {
  if (typeof dnsName !== 'string') return null;
  const host = dnsName.toLowerCase().replace(/\.$/, '');
  const labels = host.split('.');
  if (labels.length < 4 || labels.at(-2) !== 'ts' || labels.at(-1) !== 'net') return null;
  if (!labels.every(label => LABEL_RE.test(label))) return null;
  return labels.slice(1).join('.');
}

function originPort(remoteOrigin) {
  if (typeof remoteOrigin !== 'string') return null;
  const url = URL.parse(remoteOrigin);
  if (!url || url.protocol !== 'https:' || url.origin !== remoteOrigin) return null;
  return url.port ? Number(url.port) : 443;
}

function candidateAddresses(dnsName, ports) {
  return ports.map(port => (port === 443 ? dnsName : `${dnsName}:${port}`));
}

export function extractCandidates(statusJson, {remoteOrigin} = {}) {
  if (!statusJson || typeof statusJson !== 'object') return {tailnet: null, candidates: []};
  const selfDns = typeof statusJson.Self?.DNSName === 'string'
    ? statusJson.Self.DNSName.toLowerCase().replace(/\.$/, '')
    : null;
  const suffix = tailnetSuffixFromDns(selfDns)
    ?? (typeof statusJson.MagicDNSSuffix === 'string' && tailnetSuffixFromDns(`self.${statusJson.MagicDNSSuffix}`)
      ? statusJson.MagicDNSSuffix.toLowerCase().replace(/\.$/, '')
      : null);
  if (!suffix) return {tailnet: null, candidates: []};

  const preferredPort = originPort(remoteOrigin) ?? 8443;
  const ports = preferredPort === 443 ? [443, 8443] : [preferredPort, 443];

  const seen = new Set();
  const peers = [];
  for (const peer of Object.values(statusJson.Peer || {})) {
    if (!peer || typeof peer !== 'object') continue;
    if (peer.HostName === 'funnel-ingress-node' || peer.Expired === true || peer.ShareeNode === true) continue;
    const dnsName = typeof peer.DNSName === 'string' ? peer.DNSName.toLowerCase().replace(/\.$/, '') : '';
    if (!dnsName || dnsName === selfDns || seen.has(dnsName)) continue;
    if (tailnetSuffixFromDns(dnsName) !== suffix) continue;

    const os = typeof peer.OS === 'string' ? peer.OS.toLowerCase() : 'unknown';
    if (MOBILE_OS.has(os)) continue;

    seen.add(dnsName);
    const shortName = dnsName.split('.')[0];
    peers.push({
      name: shortName,
      dnsName,
      os,
      online: Boolean(peer.Online),
      addresses: candidateAddresses(dnsName, ports),
    });
  }

  peers.sort((a, b) =>
    Number(b.online) - Number(a.online)
    || Number(b.os === 'linux') - Number(a.os === 'linux')
    || a.name.localeCompare(b.name),
  );

  return {tailnet: suffix, candidates: peers.slice(0, MAX_CANDIDATES)};
}

export function createDiscovery({
  enabled = true,
  remoteOrigin,
  execTailscale = defaultExecTailscale,
  now = Date.now,
} = {}) {
  let cache = {at: 0, value: null};

  return {
    async list({refresh = false} = {}) {
      if (!enabled) {
        return {enabled: false, available: false, tailnet: null, candidates: []};
      }
      const ts = now();
      if (!refresh && cache.value && ts - cache.at < CACHE_TTL_MS) return cache.value;

      const raw = await execTailscale();
      if (!raw) {
        const result = {enabled: true, available: false, tailnet: null, candidates: [], error: 'Tailscale is not running or not installed'};
        cache = {at: ts, value: result};
        return result;
      }

      try {
        const parsed = JSON.parse(raw);
        const {tailnet, candidates} = extractCandidates(parsed, {remoteOrigin});
        const result = {enabled: true, available: tailnet !== null, tailnet, candidates};
        cache = {at: ts, value: result};
        return result;
      } catch {
        const result = {enabled: true, available: false, tailnet: null, candidates: [], error: 'Unable to parse Tailscale status'};
        cache = {at: ts, value: result};
        return result;
      }
    },
  };
}
