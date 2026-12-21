// Retire / restore / purge of user systemd unit files. Directories and systemctl are injected
// (tests use temp dirs). The root helper mirrors this for system units.
import {lstat, mkdir, readdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';

export const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.service$/;
export const TIMER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.timer$/;
export const RETIRED_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.service-\d{8}T\d{6}$/;

const kind = p => lstat(p).then(s => s.isSymbolicLink() ? 'link' : s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', e => { if (e.code === 'ENOENT') return null; throw e; });
const stamp = d => d.toISOString().replace(/[-:]/g, '').slice(0, 15);
const must = async (systemctl, args) => { const r = await systemctl(args); if (!r.ok) throw Error(r.error || `systemctl ${args.join(' ')} failed`); };

async function moveAll(pairs) {
  const done = [];
  try { for (const [from, to] of pairs) { await rename(from, to); done.push([from, to]); } }
  catch (e) { for (const [from, to] of done.reverse()) await rename(to, from).catch(() => {}); throw e; }
}

async function retiredDir(retiredRoot, id) {
  if (typeof id !== 'string' || !RETIRED_ID.test(id)) throw Error('Invalid retired service id');
  const dir = path.join(retiredRoot, id);
  if (await kind(dir) !== 'dir') throw Error('Retired service not found');
  return dir;
}

async function readManifest(dir) {
  const m = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  if (!m || !UNIT_NAME.test(m.unit) || (m.timer !== null && !TIMER_NAME.test(m.timer))) throw Error('Invalid retired manifest');
  return m;
}

/** Stops and disables a unit (and its timer), then moves its files into retiredRoot/<id>/. */
export async function retireUnit({unitDir, retiredRoot, unit, timer, wasEnabled, systemctl, now = new Date(), scope = 'user'}) {
  if (!UNIT_NAME.test(unit) || (timer && !TIMER_NAME.test(timer))) throw Error('Invalid unit name');
  if (await kind(path.join(unitDir, unit)) !== 'file') throw Error(`${unit} is not a regular unit file in ${unitDir}`);
  const hasTimer = !!timer && await kind(path.join(unitDir, timer)) === 'file';
  const dropIn = await kind(path.join(unitDir, unit + '.d')) === 'dir';
  if (hasTimer) await must(systemctl, ['disable', '--now', timer]);
  await must(systemctl, ['disable', '--now', unit]);
  const id = `${unit}-${stamp(now)}`, dir = path.join(retiredRoot, id);
  await mkdir(retiredRoot, {recursive: true, mode: 0o700});
  await mkdir(dir, {mode: 0o700});
  try {
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({scope, unit, timer: hasTimer ? timer : null, dropIn, wasEnabled: !!wasEnabled, retiredAt: now.toISOString()}, null, 2) + '\n');
    const names = [unit, ...(hasTimer ? [timer] : []), ...(dropIn ? [unit + '.d'] : [])];
    await moveAll(names.map(n => [path.join(unitDir, n), path.join(dir, n)]));
  } catch (e) { await rm(dir, {recursive: true, force: true}); throw e; }
  await must(systemctl, ['daemon-reload']);
  await systemctl(['reset-failed', unit]);
  return {id};
}

/** Moves a retired unit's files back. The unit stays disabled and stopped. */
export async function restoreUnit({unitDir, retiredRoot, id, systemctl}) {
  const dir = await retiredDir(retiredRoot, id), m = await readManifest(dir);
  const names = [m.unit, ...(m.timer ? [m.timer] : []), ...(m.dropIn ? [m.unit + '.d'] : [])];
  for (const n of names) if (await kind(path.join(unitDir, n)) !== null) throw Error(`${n} already exists; remove or rename it before restoring`);
  await moveAll(names.map(n => [path.join(dir, n), path.join(unitDir, n)]));
  await rm(dir, {recursive: true, force: true});
  await must(systemctl, ['daemon-reload']);
  return {unit: m.unit};
}

/** Permanently deletes a retired unit's folder. */
export async function purgeRetired({retiredRoot, id}) {
  await rm(await retiredDir(retiredRoot, id), {recursive: true, force: true});
}

/** Lists retired units with a valid manifest, newest first. */
export async function listRetired({retiredRoot, scope}) {
  const entries = await readdir(retiredRoot, {withFileTypes: true}).catch(() => []);
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || !RETIRED_ID.test(e.name)) continue;
    try { const m = await readManifest(path.join(retiredRoot, e.name)); out.push({id: e.name, scope, unit: m.unit, timer: m.timer, retiredAt: m.retiredAt, wasEnabled: !!m.wasEnabled}); } catch {}
  }
  return out.sort((a, b) => String(b.retiredAt).localeCompare(String(a.retiredAt)));
}
