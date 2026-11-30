import {execFile} from 'node:child_process';
import {access, lstat, readdir, readlink, statfs} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {findOnPath} from './agents.mjs';
import {invalidateDeletedOpenCache} from './space.mjs';
import {sudoAllows} from './sudo.mjs';
export {ageFactor, toolFor, findCandidates} from './candidates.mjs';

const HELPER = '/usr/local/sbin/homebase-power', HOME = os.homedir(), MB = 1048576;
export const JOURNAL_KEEP = '500M';
const JOURNAL_KEEP_BYTES = 500 * MB;

const exec = (bin, args, {timeout = 15000, input} = {}) => new Promise(res => {
  const child = execFile(bin, args, {timeout, maxBuffer: 8388608}, (e, stdout, stderr) => res({ok: !e, stdout: stdout || '', stderr: (stderr || '').trim(), code: e?.code}));
  if (input != null) child.stdin.end(input); else child.stdin?.end();
});
export function parseSize(text) {
  const m = /([\d.]+)\s*([KMGTP]?)(i?B)?/i.exec(String(text).trim()); if (!m) return 0;
  return Math.round(Number(m[1]) * (m[3]?.toUpperCase() === 'B' ? 1000 : 1024) ** ({'': 0, K: 1, M: 2, G: 3, T: 4, P: 5}[m[2].toUpperCase()]));
}
export const disabledSnaps = listing => listing.split('\n').slice(1).map(l => l.trim().split(/\s+/))
  .filter(f => f.length >= 6 && f.at(-1).split(',').includes('disabled') && /^[a-z0-9][a-z0-9-]{0,39}$/.test(f[0]) && /^x?\d{1,10}$/.test(f[2])).map(f => ({name: f[0], rev: f[2]}));

const allocated = p => lstat(p).then(s => s.blocks * 512, () => 0);
const du = async p => { const r = await exec('du', ['-sx', '-B1', '--', p], {timeout: 20000}); return r.stdout ? Number(r.stdout.split(/\s/)[0]) || 0 : 0; };
const rootCleanupAllowed = () => sudoAllows(`${HELPER} cleanup`);

export function createTools({ollama = 'http://127.0.0.1:11434', home = HOME} = {}) {
  const viaHelper = (...args) => async () => { const r = await exec('sudo', ['-n', HELPER, 'cleanup', ...args], {timeout: 600000}); if (!r.ok) throw Error(r.stderr.split('\n').pop() || 'Cleanup failed'); return JSON.parse(r.stdout).done.join('\n'); };
  const userTool = (bin, args) => async () => {
    const binary = await findOnPath(bin, `${process.env.PATH || ''}:${path.join(home, '.local/bin')}`); if (!binary) throw Error(`${bin} is not installed`);
    const r = await exec(binary, args, {timeout: 600000}); if (!r.ok) throw Error(r.stderr.split('\n').pop() || `${bin} failed`);
    return (r.stdout.trim() || r.stderr).split('\n').slice(-3).join('\n');
  };
  let dfCache = {at: 0, promise: null};
  const dockerPrune = (...args) => {
    const run = userTool('docker', [...args, 'prune', '-af']);
    return () => run().finally(() => { dfCache = {at: 0, promise: null}; });
  };
  const dockerDf = () => {
    const now = Date.now();
    if (dfCache.promise && now - dfCache.at < 2000) return dfCache.promise;
    const promise = exec('docker', ['system', 'df', '--format', '{{json .}}'], {timeout: 20000}).then(r => {
      if (!r.ok) return null;
      return Object.fromEntries(r.stdout.trim().split('\n').filter(Boolean).map(l => { const j = JSON.parse(l); return [j.Type, {reclaimable: parseSize(j.Reclaimable), count: Number(j.TotalCount) || 0}]; }));
    });
    dfCache = {at: now, promise};
    return promise;
  };
  const dirTool = (id, label, category, command, about, rel, bin, args) => ({id, label, category, root: false, command, about, measure: async () => { const p = path.join(home, rel); return (await lstat(p).catch(() => null)) ? {bytes: await du(p), detail: p} : null; }, run: userTool(bin, args)});
  return [
    {id: 'apt', label: 'Clean the APT package cache', category: 'apt-cache', root: true, command: 'sudo apt clean', about: 'Deletes downloaded .deb files. apt downloads them again if they are ever needed.',
      measure: async () => {
        const dir = '/var/cache/apt/archives', names = await readdir(dir).catch(() => null); if (!names) return null;
        const debs = names.filter(n => n.endsWith('.deb')), sum = async ps => (await Promise.all(ps.map(allocated))).reduce((a, b) => a + b, 0);
        return {bytes: await sum(debs.map(n => path.join(dir, n))) + await sum(['pkgcache.bin', 'srcpkgcache.bin'].map(n => path.join('/var/cache/apt', n))), detail: debs.length ? `${debs.length} downloaded package${debs.length === 1 ? '' : 's'} and apt’s index cache` : 'apt’s package index cache'};
      }, run: viaHelper('apt')},
    {id: 'journal', label: `Shrink the system journal to ${JOURNAL_KEEP}`, category: 'journal', root: true, command: `sudo journalctl --vacuum-size=${JOURNAL_KEEP}`, about: 'Deletes the oldest archived log entries. Recent logs are kept.',
      measure: async () => { const r = await exec('journalctl', ['--disk-usage']), m = /take up ([\d.]+\s*[KMGTP]?)/i.exec(r.stdout + r.stderr); if (!m) return null; const u = parseSize(m[1]); return {bytes: Math.max(0, u - JOURNAL_KEEP_BYTES), detail: `Journal uses ${(u / MB).toFixed(0)} MB`}; }, run: viaHelper('journal', JOURNAL_KEEP)},
    {id: 'snaps', label: 'Remove disabled snap revisions', category: 'snaps', root: true, command: 'sudo snap remove <name> --revision <rev>  # for each disabled revision in `snap list --all`', about: 'Snap keeps the previous version of each app for rollback. Removing it gives up that rollback.',
      measure: async () => {
        if (!(await access('/run/snapd.socket').then(() => true, () => false))) return null;
        const r = await exec('snap', ['list', '--all'], {timeout: 5000}); if (!r.ok) return null;
        const list = disabledSnaps(r.stdout);
        return {bytes: (await Promise.all(list.map(s => allocated(`/var/lib/snapd/snaps/${s.name}_${s.rev}.snap`)))).reduce((a, b) => a + b, 0), detail: list.length ? list.map(s => `${s.name} ${s.rev}`).join(', ') : 'No disabled revisions'};
      }, run: viaHelper('snaps')},
    {id: 'docker-build', label: 'Remove Docker build cache', category: 'containers', root: false, command: 'docker builder prune -af', about: 'Deletes cached build layers. The next image build is slower.',
      measure: async () => { const df = await dockerDf(); return df?.['Build Cache'] ? {bytes: df['Build Cache'].reclaimable, detail: `${df['Build Cache'].count} cache entries`} : null; }, run: dockerPrune('builder')},
    {id: 'docker-images', label: 'Remove unused Docker images', category: 'containers', root: false, command: 'docker image prune -af', about: 'Deletes images no container uses, including stopped containers’ images being kept around. They are pulled again when needed.',
      measure: async () => { const df = await dockerDf(); return df?.Images ? {bytes: df.Images.reclaimable, detail: `${df.Images.count} images`} : null; }, run: dockerPrune('image')},
    dirTool('pip', 'Clear the pip download cache', 'pkg-cache', 'pip cache purge', 'Deletes cached Python packages. pip downloads them again when needed.', '.cache/pip', 'pip3', ['cache', 'purge']),
    dirTool('npm', 'Clear the npm cache', 'pkg-cache', 'npm cache clean --force', 'Deletes cached npm packages. npm downloads them again when needed.', '.npm/_cacache', 'npm', ['cache', 'clean', '--force']),
    dirTool('trash', 'Empty the trash', 'trash', 'gio trash --empty', 'Permanently deletes what is already in your trash.', '.local/share/Trash', 'gio', ['trash', '--empty']),
    {id: 'ollama', label: 'Remove an Ollama model', category: 'models', root: false, command: 'ollama rm <model>', perItem: true, about: 'Deletes a downloaded model. Layers shared with other models stay. `ollama pull` gets it back.',
      measure: async () => {
        const r = await fetch(`${ollama}/api/tags`, {signal: AbortSignal.timeout(3000)}).then(x => x.ok ? x.json() : null).catch(() => null); if (!r) return null;
        const items = (r.models || []).map(m => ({name: String(m.name), bytes: Number(m.size) || 0, modified: Date.parse(m.modified_at) || null}));
        return {bytes: items.reduce((a, m) => a + m.bytes, 0), detail: `${items.length} model${items.length === 1 ? '' : 's'}`, items};
      },
      run: async model => {
        const r = await fetch(`${ollama}/api/tags`, {signal: AbortSignal.timeout(3000)}).then(x => x.json());
        if (!(r.models || []).some(m => m.name === model)) throw Error('Unknown model');
        const del = await fetch(`${ollama}/api/delete`, {method: 'DELETE', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({model}), signal: AbortSignal.timeout(60000)});
        if (!del.ok) throw Error(`Ollama refused: ${(await del.text()).slice(0, 200)}`);
        return `Removed ${model}`;
      }},
  ];
}

let openCache = {at: 0, paths: []};
async function scanOpenPaths(proc) {
  const pids = (await readdir(proc).catch(() => [])).filter(p => /^\d+$/.test(p)), out = [];
  for (let i = 0; i < pids.length; i += 32) {
    await Promise.all(pids.slice(i, i + 32).map(async pid => {
      const fdDir = path.join(proc, pid, 'fd'), fds = await readdir(fdDir).catch(() => []);
      if (!fds.length) return;
      const links = await Promise.all(fds.map(fd => readlink(path.join(fdDir, fd)).catch(() => null)));
      for (const l of links) if (l?.startsWith('/')) out.push(l.endsWith(' (deleted)') ? l.slice(0, -10) : l);
    }));
  }
  return out;
}
export async function openPaths(proc = '/proc') {
  if (proc === '/proc' && Date.now() - openCache.at < 2000) return openCache.paths;
  const paths = await scanOpenPaths(proc);
  if (proc === '/proc') openCache = {at: Date.now(), paths};
  return paths;
}
export const usedOn = p => statfs(p).then(s => (s.blocks - s.bfree) * s.bsize, () => null);

export function createCleanup({tools = createTools(), record = () => {}, rootAllowed = rootCleanupAllowed} = {}) {
  let measured = {at: 0, value: null}, measuring = null, generation = 0, running = null;
  async function measureAll(force = false) {
    // The cleanup route starts this before its parallel deleted-file lookup.
    if (force) invalidateDeletedOpenCache();
    if (!force && measured.value && Date.now() - measured.at < 300000) return measured.value;
    if (measuring) return measuring;
    const started = generation;
    const promise = (async () => {
      const canRoot = await rootAllowed();
      const value = await Promise.all(tools.map(async t => {
        const m = await t.measure().catch(() => null);
        return {id: t.id, label: t.label, about: t.about, command: t.command, root: t.root, category: t.category, perItem: !!t.perItem, available: !!m, runnable: !!m && (!t.root || canRoot), bytes: m?.bytes ?? 0, detail: m?.detail ?? null, items: m?.items};
      }));
      if (generation === started) measured = {at: Date.now(), value};
      return value;
    })().finally(() => { if (measuring === promise) measuring = null; });
    measuring = promise;
    return promise;
  }
  async function run(id, arg) {
    const tool = tools.find(t => t.id === id);
    if (!tool) throw Error('Unknown cleanup');
    if (tool.perItem ? typeof arg !== 'string' || !arg || arg.length > 200 : arg !== undefined && arg !== null) throw Error('Invalid cleanup target');
    if (tool.root && !(await rootAllowed())) throw Error('Run the administrator setup again to allow this from the dashboard, or copy the command');
    if (running) throw Error(`Another cleanup is running (${running})`);
    running = tool.label;
    const probe = id === 'apt' || id === 'journal' || id === 'snaps' ? '/var' : id === 'ollama' ? '/usr/share/ollama' : HOME, before = await usedOn(probe);
    try {
      const output = await tool.run(arg ?? undefined), after = await usedOn(probe), freed = before != null && after != null ? Math.max(0, before - after) : null;
      record(`Cleanup: ${tool.label}${arg ? ` (${arg})` : ''}${freed != null ? ` freed ${(freed / MB).toFixed(0)} MB` : ''}`);
      return {output, freed};
    } finally {
      generation++;
      measured = {at: 0, value: null};
      measuring = null;
      invalidateDeletedOpenCache();
      running = null;
    }
  }
  return {measureAll, run};
}
