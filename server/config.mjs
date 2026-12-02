// Machine-specific configuration loaded from ~/.config/homebase/config.json and env overrides.
import {readFileSync, statSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseTariff} from './tariff.mjs';
import {parseOverrides} from './features.mjs';
import {isRole} from './authz.mjs';
import {parseAllowedOrigins} from './cors.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = os.homedir(), expand = p => typeof p === 'string' && p.startsWith('~/') ? path.join(home, p.slice(2)) : p;
export const CONFIG_PATH = process.env.HOMEBASE_CONFIG || path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'homebase', 'config.json');

let file = {};
try { file = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); }
catch (e) { if (e.code !== 'ENOENT') console.error(`Homebase: ignoring unreadable config ${CONFIG_PATH}: ${e.message}`); }

const port = Number(process.env.HOMEBASE_PORT || file.port) || 8787;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid Homebase port: ' + port);

const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
let defaultServeSocket = path.join(home, '.local/state/homebase/serve.sock');
try { if (statSync(runtimeDir).isDirectory()) defaultServeSocket = path.join(runtimeDir, 'homebase', 'serve.sock'); } catch {}
let serveSocket = process.env.HOMEBASE_SERVE_SOCKET || file.tailscale?.socket;
if (serveSocket && (typeof serveSocket !== 'string' || !path.isAbsolute(serveSocket) || serveSocket.includes('\0') || Buffer.byteLength(serveSocket) > 100)) {
  console.error('Homebase: ignoring invalid Tailscale socket path — expected an absolute path of at most 100 bytes');
  serveSocket = undefined;
}

const defaults = {'user:homebase.service': {name: 'Homebase', description: 'Your server dashboard'}, 'system:ollama.service': {name: 'Ollama', description: 'Local model server', port: 11434}};
const services = {};
for (const [id, entry] of Object.entries(file.services && typeof file.services === 'object' ? file.services : {}))
  if (/^(user|system):[A-Za-z0-9][A-Za-z0-9_.-]*\.service$/.test(id) && entry && typeof entry === 'object') services[id] = {...defaults[id], ...entry};
for (const [id, entry] of Object.entries(defaults)) services[id] ??= {...entry};
services['user:homebase.service'].port = port;
for (const s of Object.values(services)) if (s.port && !s.url && s.probe !== 'tcp') s.url = `http://127.0.0.1:${s.port}`;

const sites = (Array.isArray(file.traffic?.sites) ? file.traffic.sites : [])
  .filter(s => s && /^[a-z0-9][a-z0-9-]{0,40}$/.test(s.id) && /^[A-Za-z0-9._-]{1,60}$/.test(s.prefix || ''))
  .map(s => ({id: s.id, name: String(s.name || s.id), unit: s.unit, port: Number(s.port) || null, prefix: s.prefix}));

const tapo = file.energy?.tapo;
const energy = {
  tapo: tapo && typeof tapo.host === 'string' && /^[A-Za-z0-9.-]{1,253}$/.test(tapo.host) && typeof tapo.email === 'string' && typeof tapo.password === 'string' && tapo.email && tapo.password
    ? {host: tapo.host, email: tapo.email, password: tapo.password} : null,
  tariff: parseTariff(file.energy?.tariff, {pricePerKwh: Number(file.energy?.pricePerKwh) || 0, currency: typeof file.energy?.currency === 'string' ? file.energy.currency : '', vat: file.energy?.vat}),
  householdKwh: Number(file.energy?.householdKwh) > 0 ? Number(file.energy.householdKwh) : 0,
};
if (file.energy?.tapo && !energy.tapo) console.error('Homebase: ignoring energy.tapo in config — it needs "host", "email" and "password"');

const rawAi = file.aiLimits && typeof file.aiLimits === 'object' ? file.aiLimits : {};
const aiWarnAt = Array.isArray(rawAi.warnAt) && rawAi.warnAt.length === 2 && rawAi.warnAt.every(n => typeof n === 'number' && n > 0 && n <= 100) && rawAi.warnAt[0] < rawAi.warnAt[1] ? [rawAi.warnAt[0], rawAi.warnAt[1]] : [80, 95];
const displayName = typeof file.displayName === 'string' ? file.displayName.trim() : '';
const owner = process.env.HOMEBASE_TAILSCALE_LOGIN || file.tailscale?.login || undefined;

function parseRoles(raw) {
  if (raw === undefined) return Object.freeze({});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn('Homebase: ignoring invalid access.roles config (expected an object)');
    return Object.freeze({});
  }
  return Object.freeze(Object.fromEntries(Object.entries(raw).filter(([login, role]) => {
    if (login === owner) return false;
    if (login.length > 0 && login.length <= 254 && isRole(role)) return true;
    console.warn('Homebase: ignoring invalid access.roles entry');
    return false;
  })));
}

export const config = Object.freeze({
  port,
  displayName: displayName && displayName.length <= 64 ? displayName : undefined,
  configPath: CONFIG_PATH.startsWith(home + '/') ? '~' + CONFIG_PATH.slice(home.length) : CONFIG_PATH,
  tailscale: {origin: process.env.HOMEBASE_TAILSCALE_ORIGIN || file.tailscale?.origin || undefined, login: owner, socket: serveSocket || defaultServeSocket},
  access: Object.freeze({roles: parseRoles(file.access?.roles), allowedOrigins: parseAllowedOrigins(file.access?.allowedOrigins)}),
  services,
  storage: {trashDays: Number.isInteger(file.storage?.trashDays) && file.storage.trashDays >= 0 && file.storage.trashDays <= 365 ? file.storage.trashDays : 7},
  hiddenUnits: ['server-night-sleep', 'snap.', ...(Array.isArray(file.hiddenUnits) ? file.hiddenUnits : [])],
  traffic: {sites, logDir: expand(file.traffic?.logDir) || path.join(home, '.local/state/homebase-sites'), controlFile: expand(file.traffic?.controlFile) || path.join(home, '.config/homebase/access-control.json')},
  updates: {check: file.updates?.check !== false},
  discovery: Object.freeze({enabled: file.discovery?.enabled !== false}),
  energy,
  aiLimits: {enabled: rawAi.enabled !== false, claudeApi: rawAi.claudeApi !== false, codexApi: rawAi.codexApi !== false, antigravityApi: rawAi.antigravityApi !== false, warnAt: aiWarnAt},
  features: parseOverrides(file.features),
  powerHelper: '/usr/local/sbin/homebase-power',
  setupCommand: `sudo python3 ${path.join(ROOT, 'system', 'install-power.py')} --user ${os.userInfo().username}`,
});
