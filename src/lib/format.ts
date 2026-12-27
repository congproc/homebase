import {useCallback, useEffect, useState} from 'react';
import {toast} from 'sonner';
import type {Disk, FeatureId, Features, Level, Status} from './types';

export const bytes = (v = 0) => v >= 1024 ** 4 ? (v / 1024 ** 4).toFixed(2) + ' TB' : v >= 1024 ** 3 ? (v / 1024 ** 3).toFixed(1) + ' GB' : v >= 1024 ** 2 ? (v / 1024 ** 2).toFixed(1) + ' MB' : v >= 1024 ? (v / 1024).toFixed(1) + ' KB' : Math.round(v) + ' B';
export const rate = (v = 0) => bytes(v) + '/s';
export const elapsed = (v = 0) => {
  v = Math.max(0, v);
  if (v >= 86400) return `${Math.floor(v / 86400)}d ${Math.floor((v % 86400) / 3600)}h ${Math.floor((v % 3600) / 60)}m`;
  if (v >= 3600) return `${Math.floor(v / 3600)}h ${Math.floor((v % 3600) / 60)}m`;
  return v >= 60 ? `${Math.floor(v / 60)}m ${Math.floor(v % 60)}s` : `${Math.floor(v)}s`;
};
export const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 5 ? 'just now' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 172800 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
};
export const until = (ms: number) => {
  if (ms <= 0) return 'now';
  const m = Math.floor(ms / 60000);
  if (m < 1) return '< 1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
};

export function nextWakeSummary(wakeTime?: string | null, timezone?: string, now = new Date()): {wakeTime: string; day: 'today' | 'tomorrow'; inText: string} | null {
  if (!wakeTime || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(wakeTime)) return null;
  const [wakeH, wakeM] = wakeTime.split(':').map(Number);
  let nowH = now.getHours(), nowM = now.getMinutes(), nowS = now.getSeconds();
  if (timezone) {
    try {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: timezone,
      }).formatToParts(now).map(p => [p.type, p.value]));
      nowH = Number(parts.hour) % 24;
      nowM = Number(parts.minute) || 0;
      nowS = Number(parts.second) || 0;
    } catch { /* fall back to local clock */ }
  }
  const diffSec = (wakeH * 3600 + wakeM * 60) - (nowH * 3600 + nowM * 60 + nowS);
  const today = diffSec > 60;
  const secondsUntil = today ? diffSec : diffSec + 86400;
  return {wakeTime, day: today ? 'today' : 'tomorrow', inText: until(secondsUntil * 1000)};
}

export type ContainerPort = {hostPort: number; containerPort: number; proto: string; localOnly: boolean};
const LOOPBACK_HOST = /^(?:127(?:\.\d{1,3}){3}|::1|localhost)$/i;

export function parseContainerPorts(raw?: string): ContainerPort[] {
  if (!raw) return [];
  const byHostPort = new Map<number, ContainerPort>();
  for (const part of raw.split(',')) {
    const m = part.trim().match(/^(?:\[([^\]]+)\]|([^:]+))?:(\d+)->(\d+)\/(tcp|udp)$/i);
    if (!m) continue;
    const hostIp = (m[1] || m[2] || '').trim();
    const hostPort = Number(m[3]), containerPort = Number(m[4]), proto = m[5].toLowerCase();
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) continue;
    const localOnly = LOOPBACK_HOST.test(hostIp);
    const existing = byHostPort.get(hostPort);
    if (!existing) byHostPort.set(hostPort, {hostPort, containerPort, proto, localOnly});
    else if (!localOnly) existing.localOnly = false;
  }
  return [...byHostPort.values()].sort((a, b) => a.hostPort - b.hostPort);
}
export const since = (ms: number) => { const d = ms / 86400000; return d < 60 ? ago(ms) : d < 548 ? `${Math.round(d / 30.44)} months ago` : `${Math.round(d / 365.25)} years ago`; };
export const clock = (t: number, seconds = false) => new Date(t).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', ...(seconds ? {second: '2-digit'} : {})});
export const levelFor = (p: number, warn = 75, crit = 90): Level => p >= crit ? 'critical' : p >= warn ? 'warn' : 'ok';
export const levelColor: Record<Level, string> = {ok: 'var(--lime)', warn: 'var(--amber)', critical: 'var(--red)', offline: 'var(--red)', pending: 'var(--text-3)'};
export const watts = (v = 0) => v >= 100 ? `${Math.round(v)} W` : `${(Math.round(v * 10) / 10).toFixed(1)} W`;
export const energy = (wh = 0) => wh >= 1000 ? `${(wh / 1000).toFixed(wh >= 100000 ? 0 : 2)} kWh` : `${Math.round(wh)} Wh`;
export const featureOn = (f: Features | null | undefined, id: FeatureId) => f?.[id]?.on ?? true;
export function money(v: number, currency = '') {
  const whole = currency === 'VND' || v >= 100;
  try { if (/^[A-Z]{3}$/.test(currency)) return new Intl.NumberFormat(undefined, {style: 'currency', currency, maximumFractionDigits: whole ? 0 : 2}).format(v); } catch { /* unknown */ }
  return `${whole ? Math.round(v).toLocaleString() : v.toFixed(2)}${currency ? ' ' + currency : ''}`;
}
export const cost = (wh: number, price?: number | null, currency = '') => price ? money((wh / 1000) * price, currency) : null;

export function diskHealth(disk: Disk): {level: Level; reasons: string[]} {
  const reasons: string[] = []; let level: Level = 'ok'; const name = disk.model || disk.name;
  if (disk.smart?.state === 'ok' && disk.smart.level && disk.smart.level !== 'ok') { level = disk.smart.level; reasons.push(...(disk.smart.warnings || []).map(w => `${name}: ${w}`)); }
  const t = disk.temperature;
  if (t != null) {
    const crit = disk.tempCrit ?? (disk.rotational ? 55 : 80), warn = disk.tempWarn && disk.tempWarn < crit ? disk.tempWarn : crit - (disk.rotational ? 5 : 10);
    if (t >= crit) { level = 'critical'; reasons.push(`${name} at ${Math.round(t)}°C`); }
    else if (t >= warn) { if (level === 'ok') level = 'warn'; reasons.push(`${name} running hot (${Math.round(t)}°C)`); }
  }
  return {level, reasons};
}

export function workloadLabel(d: Status | null): {text: string; level: Level} {
  if (!d || !d.cores) return {text: '—', level: 'pending'};
  const ratio = d.load[0] / Math.max(1, d.cores);
  if (ratio >= 1) return {text: 'Heavy', level: 'critical'};
  if (ratio >= 0.6) return {text: 'Busy', level: 'warn'};
  return {text: 'Light', level: 'ok'};
}

export function health(d: Status | null, error: string): {level: Level; title: string; reasons: string[]} {
  if (!d) return {level: error ? 'offline' : 'pending', title: error ? 'Server offline' : 'Connecting', reasons: []};
  if (error) return {level: 'offline', title: 'Server offline', reasons: ['Showing last saved readings']};
  const reasons: string[] = []; let level = 'ok' as Level;
  const raise = (l: Level, r?: string) => { if (l === 'critical') level = 'critical'; else if (l === 'warn' && level === 'ok') level = 'warn'; if (r) reasons.push(r); };
  const check = (label: string, val: number, w: number, c: number) => { const l = levelFor(val, w, c); if (l !== 'ok') raise(l, `${label} at ${val}%`); };
  check('CPU', d.cpu, 75, 90); check('Memory', d.memory.percent, 80, 92); if (d.disk) check('Storage', d.disk.percent, 80, 92);
  for (const disk of d.disks?.items || []) { const dh = diskHealth(disk); raise(dh.level); reasons.push(...dh.reasons); }
  const plug = d.energy?.available ? d.energy.device : null;
  if (plug?.overheated || plug?.protection.length) raise('warn', plug.overheated ? 'Smart plug is overheating' : `Smart plug protection: ${plug.protection.join(', ').replace(/_/g, ' ')}`);
  if (d.load[0] > d.cores) raise('warn', 'CPU workload is very high');
  return {level, title: level === 'critical' ? 'Needs immediate attention' : level === 'warn' ? 'Needs attention' : 'Everything looks good', reasons};
}

export async function apiPost<T = Record<string, unknown>>(url: string, token: string | undefined, body: object): Promise<T> {
  if (!token) throw Error('Still connecting, try again in a moment');
  const r = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Server-Token': token}, body: JSON.stringify(body)});
  const v = await r.json() as T & {error?: string};
  if (!r.ok) throw Error(v.error || 'Request failed');
  return v;
}

export const copyText = (text: string, msg = 'Copied', fallback = 'Copy it manually') =>
  navigator.clipboard?.writeText(text).then(() => toast.success(msg), () => toast.error(fallback));

const clientCache = new Map<string, unknown>();
export function getCached<T>(key: string): T | null {
  return (clientCache.get(key) as T | undefined) ?? null;
}
export function setCached<T>(key: string, value: T): T {
  if (clientCache.size > 128 && !clientCache.has(key)) clientCache.delete(clientCache.keys().next().value!);
  clientCache.set(key, value);
  return value;
}

export function usePolled<T>(url: string, every: number) {
  const [data, setData] = useState<T | null>(() => getCached<T>(url));
  const setAndCache = useCallback((next: React.SetStateAction<T | null>) => {
    setData(prev => {
      const val = typeof next === 'function' ? (next as (p: T | null) => T | null)(prev) : next;
      if (val !== null) setCached(url, val);
      return val;
    });
  }, [url]);
  const refresh = useCallback(async () => {
    try { const r = await fetch(url); if (r.ok) { const v = await r.json() as T; setCached(url, v); setData(v); } } catch { /* next poll */ }
  }, [url]);
  useEffect(() => {
    const cached = getCached<T>(url);
    if (cached) setData(cached);
    const first = setTimeout(refresh, 0);
    const id = setInterval(() => { if (!document.hidden) refresh(); }, every);
    const onVis = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearTimeout(first); clearInterval(id); document.removeEventListener('visibilitychange', onVis); };
  }, [url, refresh, every]);
  return [data, setAndCache, refresh] as const;
}

export function registerMonitoringTool() {
  const ctx = (document as Document & {modelContext?: {registerTool: (t: unknown, o: {signal: AbortSignal}) => void | Promise<void>}}).modelContext;
  if (!ctx?.registerTool) return;
  const ctl = new AbortController();
  try {
    Promise.resolve(ctx.registerTool({
      name: 'read_server_status', description: 'Read current local host health, resource usage, and service inventory. Does not change the server.',
      inputSchema: {type: 'object', properties: {}, additionalProperties: false}, annotations: {readOnlyHint: true, untrustedContentHint: true},
      async execute(input: unknown) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) throw new Error('Expected an empty object');
        const r = await fetch('/api/status'); if (!r.ok) throw new Error('Local monitoring agent unavailable');
        const s = {...await r.json() as Record<string, unknown>}; delete s.token; return s;
      },
    }, {signal: ctl.signal})).catch(() => {});
  } catch { /* unsupported */ }
  return () => ctl.abort();
}
