import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {existsSync, readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {ROOT, config} from './config.mjs';

const exec = promisify(execFile);
export const REPO = 'congproc/homebase';
const API = `https://api.github.com/repos/${REPO}/releases/latest`, CHECK_EVERY = 43200000;
const STATE_DIR = path.join(os.homedir(), '.local/state/homebase'), LOG = path.join(STATE_DIR, 'update.log'), WORK = path.join(os.homedir(), '.cache/homebase-update');
const ROOT_FILES = [['homebase-power', '/usr/local/sbin/homebase-power'], ['server-smart-sleep', '/usr/local/sbin/server-smart-sleep'], ['server-night-sleep', '/usr/local/sbin/server-night-sleep'], ['server-night-sleep.service', '/etc/systemd/system/server-night-sleep.service'], ['server-night-sleep.timer', '/etc/systemd/system/server-night-sleep.timer']];
export const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
export const SOURCE_CHECKOUT = existsSync(path.join(ROOT, 'src')) || existsSync(path.join(ROOT, 'package-lock.json'));
const INSTANCE = `${process.pid}-${Date.now()}`, ANSI = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

export function compareVersions(a, b) {
  const p = v => String(v).replace(/^v/, '').split(/[.+-]/).slice(0, 3).map(n => parseInt(n, 10) || 0), [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

let latest = null, checkedAt = 0, checkError = null, checking = null, job = null;
async function fetchLatest() {
  const r = await fetch(API, {headers: {Accept: 'application/vnd.github+json', 'User-Agent': `homebase/${VERSION}`}, signal: AbortSignal.timeout(10000)});
  if (r.status === 403 || r.status === 429) throw Error('GitHub rate limit reached; try again later');
  if (!r.ok) throw Error(`GitHub answered ${r.status}`);
  const j = await r.json(), version = String(j.tag_name || '').replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Unexpected release tag ' + j.tag_name);
  const asset = n => (j.assets || []).find(a => a.name === n)?.browser_download_url;
  return {version, tag: j.tag_name, name: j.name || j.tag_name, notes: String(j.body || '').slice(0, 4000), url: j.html_url, publishedAt: j.published_at, tarball: asset(`homebase-${version}.tar.gz`), checksum: asset(`homebase-${version}.tar.gz.sha256`)};
}
export const checkForUpdate = (force = false) => !force && Date.now() - checkedAt < CHECK_EVERY ? Promise.resolve()
  : (checking ??= fetchLatest().then(l => { latest = l; checkError = null; }, e => { checkError = e.name === 'TimeoutError' ? 'GitHub did not answer' : e.message; }).finally(() => { checkedAt = Date.now(); checking = null; }));

async function rootIntegration() {
  if (!existsSync('/usr/local/sbin/homebase-power')) return {installed: false, outdated: []};
  const checks = await Promise.all(ROOT_FILES.map(async ([src, dest]) => {
    const [a, b] = await Promise.all([readFile(path.join(ROOT, 'system', src)).catch(() => null), readFile(dest).catch(() => null)]);
    return a && (!b || !a.equals(b)) ? src : null;
  }));
  return {installed: true, outdated: checks.filter(Boolean), command: config.setupCommand};
}
const readUpdateLog = async () => (await readFile(LOG, 'utf8').catch(() => '')).replace(ANSI, '').trim();
const logTail = async () => (await readUpdateLog()).split('\n').slice(-15).join('\n');
const git = args => exec('git', ['-C', ROOT, ...args], {timeout: 10000}).then(r => r.stdout.trim());
async function gitBlocker() {
  try {
    const [status, upstream] = await Promise.all([
      git(['status', '--porcelain', '--untracked-files=no']),
      git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => null),
    ]);
    if (status) return 'This checkout has uncommitted changes. Commit or stash them, then update.';
    if (upstream === null) return 'This checkout’s branch has no upstream to pull from.';
    return null;
  } catch (e) { return e.code === 'ENOENT' ? 'git is not installed.' : 'This copy is not a git checkout; reinstall it from a release.'; }
}
export const updateAvailable = () => !!latest && compareVersions(latest.version, VERSION) > 0 && !!latest.tarball && !!latest.checksum;

export async function updateStatus() {
  if (job?.state === 'installing') {
    const log = await readUpdateLog();
    const exit = log.match(/(?:^|\n)homebase-update-exit=(\d+)$/);
    if (exit && exit[1] !== '0') {
      const fix = log.match(/^--- Homebase (?:2\.0 needs a one-time sudo step|cannot migrate Tailscale Serve) ---\n([^\n]+)\n[\s\S]*?^--- end ---$/m)?.[1].trim();
      job = {...job, state: 'failed', error: fix || 'The installer failed. See update log.'};
    } else if (exit) job = {...job, state: 'done'};
    else if (Date.now() - job.at > 300000) job = {...job, state: 'failed', error: 'The update did not finish within 5 minutes.'};
  }
  const [blocked, rootInt, log] = await Promise.all([
    SOURCE_CHECKOUT ? gitBlocker() : null,
    rootIntegration(),
    job && (job.state === 'failed' || job.state === 'installing') ? logTail() : undefined,
  ]);
  return {
    current: VERSION, instance: INSTANCE, repo: REPO, sourceCheckout: SOURCE_CHECKOUT, method: SOURCE_CHECKOUT ? 'git' : 'release', autoCheck: config.updates.check,
    blocked, latest: latest && {version: latest.version, name: latest.name, notes: latest.notes, url: latest.url, publishedAt: latest.publishedAt},
    available: updateAvailable(), checkedAt: checkedAt || null, error: checkError,
    job: job && {...job, log}, rootIntegration: rootInt,
  };
}

async function download(url, file) {
  const r = await fetch(url, {headers: {'User-Agent': `homebase/${VERSION}`}, signal: AbortSignal.timeout(120000)});
  if (!r.ok) throw Error(`Download failed (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer()); if (buf.length > 52428800) throw Error('Download is unexpectedly large');
  await writeFile(file, buf); return buf;
}
const launch = (script, args) => exec('systemd-run', ['--user', '--collect', '--quiet', `--unit=homebase-update-${Date.now()}`, ...(process.env.XDG_CONFIG_HOME ? [`--setenv=XDG_CONFIG_HOME=${process.env.XDG_CONFIG_HOME}`] : []), '/bin/bash', '-c', script, 'homebase-update', ...args], {timeout: 15000});

export async function applyUpdate() {
  if (job && (job.state === 'downloading' || job.state === 'installing')) throw Error('An update is already in progress');
  await checkForUpdate(true);
  if (!latest) throw Error(checkError || 'Could not reach GitHub');
  if (compareVersions(latest.version, VERSION) <= 0) throw Error(`Already on the latest version (${VERSION})`);
  const {version} = latest;
  if (SOURCE_CHECKOUT) {
    const blocked = await gitBlocker(); if (blocked) throw Error(blocked);
    job = {state: 'installing', version, at: Date.now()};
    await mkdir(STATE_DIR, {recursive: true, mode: 0o700});
    await writeFile(LOG, `Updating Homebase ${VERSION} → ${version} (git checkout) at ${new Date().toISOString()}\n`, {mode: 0o600});
    try { await launch('exec >>"$1" 2>&1; cd "$2" || exit 1; git pull --ff-only && HOMEBASE_NODE="$3" bash ./install.sh --in-place; code=$?; echo "homebase-update-exit=$code"; exit $code', [LOG, ROOT, process.execPath]); }
    catch (e) { job = {state: 'failed', version, at: Date.now(), error: e.message}; throw e; }
    return updateStatus();
  }
  if (!latest.tarball || !latest.checksum) throw Error('The release has no installable package');
  job = {state: 'downloading', version, at: Date.now()};
  try {
    const name = `homebase-${version}`, dir = path.join(WORK, version), tar = path.join(dir, `${name}.tar.gz`);
    await rm(dir, {recursive: true, force: true}); await mkdir(dir, {recursive: true, mode: 0o700}); await mkdir(STATE_DIR, {recursive: true, mode: 0o700});
    const [buf, sums] = await Promise.all([download(latest.tarball, tar), download(latest.checksum, tar + '.sha256').then(b => b.toString('utf8'))]);
    const expected = sums.match(/^([0-9a-f]{64})\s/m)?.[1];
    if (!expected || createHash('sha256').update(buf).digest('hex') !== expected) throw Error('Checksum mismatch — the download was not installed');
    await exec('tar', ['xzf', tar, '-C', dir], {timeout: 60000});
    const installer = path.join(dir, name, 'install.sh'); if (!existsSync(installer)) throw Error('The package has no installer');
    await writeFile(LOG, `Updating Homebase ${VERSION} → ${version} at ${new Date().toISOString()}\n`, {mode: 0o600});
    await launch('exec >>"$1" 2>&1; HOMEBASE_NODE="$2" HOMEBASE_PREFIX="$3" bash "$4"; code=$?; echo "homebase-update-exit=$code"; rm -rf "$5"; exit $code', [LOG, process.execPath, ROOT, installer, dir]);
    job = {state: 'installing', version, at: Date.now()};
  } catch (e) { job = {state: 'failed', version, at: Date.now(), error: e.message}; throw e; }
  return updateStatus();
}
export function startUpdateChecks() { if (config.updates.check) { setTimeout(() => checkForUpdate().catch(() => {}), 15000).unref(); setInterval(() => checkForUpdate().catch(() => {}), CHECK_EVERY).unref(); } }
