// Boot switch, retire / restore / purge for hosted services (user units in-process, system units via the root helper).
import {access, readFile} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {config} from './config.mjs';
import {UNIT_NAME, retireUnit, restoreUnit, purgeRetired, listRetired} from './unit-retire.mjs';

export const USER_UNITS = path.join(os.homedir(), '.config/systemd/user');
export const USER_RETIRED = path.join(os.homedir(), '.local/state/homebase/retired-units');
export const MANAGE_ACTIONS = ['enable', 'disable', 'retire'];

const exec = (bin, args, timeout = 30000) => new Promise(resolve => execFile(bin, args, {timeout, maxBuffer: 1024 * 1024}, (e, out, err) =>
  resolve({ok: !e, output: (out || '').trim(), error: e ? ((err || '').trim() || e.message) : undefined})));
const userctl = args => exec('systemctl', ['--user', ...args]);

/** First executable path from a `systemctl show -p ExecStart` value. */
export const parseExecPath = v => (typeof v === 'string' && v.match(/\bpath=([^ ;]+)/)?.[1]) || null;

/** Paths a unit needs that do not exist (ENOENT only), or undefined. */
export async function missingPaths(props) {
  const gone = async p => { try { await access(p); return false; } catch (e) { return e.code === 'ENOENT'; } };
  const out = {}, exe = parseExecPath(props.ExecStart), wd = props.WorkingDirectory || '';
  if (exe && await gone(exe)) out.exec = exe;
  if (wd.startsWith('/') && await gone(wd)) out.dir = wd;
  return Object.keys(out).length ? out : undefined;
}

/** Whether the installed root helper has the service-management verbs. */
export const helperSupportsManage = (helper = config.powerHelper) => readFile(helper, 'utf8').then(s => /^SERVICE_MANAGEMENT = 1$/m.test(s), () => false);

/** Reason a service cannot be enabled/disabled/retired, or null. */
export function manageRefusal(s, {serviceManage, hiddenUnits = config.hiddenUnits, setupCommand = config.setupCommand}) {
  if (s.manual) return 'This service is not managed by systemd';
  if (!UNIT_NAME.test(s.unit)) return 'Invalid unit name';
  if (s.unit.startsWith('homebase')) return 'Homebase cannot disable or retire itself';
  if (['server-night-sleep', 'snap.', ...hiddenUnits].some(p => s.unit.startsWith(p))) return 'This unit is managed elsewhere';
  if (s.scope === 'system' && !serviceManage) return 'System services need the updated admin setup. Run: ' + setupCommand;
  return null;
}

async function helper(args) {
  const r = await exec('sudo', ['-n', config.powerHelper, 'service', ...args], 45000);
  if (!r.ok && /password|authentication|not allowed|may not run/i.test(r.error || '')) throw Error('System services need the updated admin setup. Run: ' + config.setupCommand);
  if (!r.ok) throw Error(r.error || `Could not ${args[0]} ${args[1]}`);
  return r.output;
}

/** Runs enable/disable/retire on a service from the inventory. */
export async function manageService(s, action, {serviceManage}) {
  if (!MANAGE_ACTIONS.includes(action)) throw Error('Unsupported service action');
  const refusal = manageRefusal(s, {serviceManage});
  if (refusal) throw Error(refusal);
  if (s.scope === 'system') { await helper([action, s.unit]); }
  else if (action === 'retire') {
    const timer = s.bootTarget && s.bootTarget !== s.unit ? s.bootTarget : s.job?.timer || null;
    await retireUnit({unitDir: USER_UNITS, retiredRoot: USER_RETIRED, unit: s.unit, timer, wasEnabled: !!s.bootEnabled, systemctl: userctl});
  } else {
    const r = await userctl([action, s.bootTarget || s.unit]);
    if (!r.ok) throw Error(r.error || `Could not ${action} ${s.unit}`);
  }
  const what = {enable: 'will start at boot', disable: 'will no longer start at boot', retire: 'retired'}[action];
  return {output: `${s.name}: ${what}`};
}

/** Restores or permanently deletes a retired unit. */
export async function retiredAction(id, scope, action, {serviceManage}) {
  if (!['restore', 'purge'].includes(action)) throw Error('Unsupported action');
  if (scope === 'system') {
    if (!serviceManage) throw Error('System services need the updated admin setup. Run: ' + config.setupCommand);
    await helper([action, id]);
  } else if (scope === 'user') {
    if (action === 'restore') await restoreUnit({unitDir: USER_UNITS, retiredRoot: USER_RETIRED, id, systemctl: userctl});
    else await purgeRetired({retiredRoot: USER_RETIRED, id});
  } else throw Error('Unknown scope');
  return {output: action === 'restore' ? 'Service restored (stopped, not enabled at boot)' : 'Retired service deleted permanently'};
}

/** Retired units of both scopes, newest first. */
export async function listAllRetired({serviceManage}) {
  const user = await listRetired({retiredRoot: USER_RETIRED, scope: 'user'});
  let system = [];
  if (serviceManage) try { system = JSON.parse(await helper(['retired', '-']) || '[]').map(r => ({...r, scope: 'system'})); } catch {}
  return [...user, ...system].sort((a, b) => String(b.retiredAt).localeCompare(String(a.retiredAt)));
}
