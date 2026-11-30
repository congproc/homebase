// Graphical desktop (display manager) status and on/off toggle.
import {execFile} from 'node:child_process';
import os from 'node:os';
import {config} from './config.mjs';
import {sudoAllows} from './sudo.mjs';

const exec = (bin, args, timeout = 10000) => new Promise(resolve => execFile(bin, args, {timeout, maxBuffer: 1024 * 1024}, (e, out, err) =>
  resolve({ok: !e, output: out.trim(), error: e ? (e.code === 'ENOENT' ? 'Not installed' : err.trim() || e.message) : undefined})));
const GRAPHICAL = new Set(['wayland', 'x11', 'mir']);
const bytes = v => /^\d+$/.test(v || '') ? Number(v) : 0;
const sumMem = out => out.split('\n').reduce((a, l) => a + (l.startsWith('MemoryCurrent=') ? bytes(l.slice(14)) : 0), 0);

export const props = (text = '') => Object.fromEntries(text.split('\n').filter(l => l.includes('=')).map(l => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));
export const desktopScope = unit => /\.scope$/.test(unit) && !unit.startsWith('homebase-tmux-') && !unit.startsWith('init.scope');

let cached = {at: 0, value: null}, inflight = null;

async function readDesktop() {
  const [dm, def, sessions, control] = await Promise.all([
    exec('systemctl', ['show', 'display-manager.service', '--property=Id', '--property=LoadState', '--property=ActiveState', '--property=MemoryCurrent']),
    exec('systemctl', ['get-default']), exec('loginctl', ['list-sessions', '--no-legend']),
    sudoAllows(`${config.powerHelper} desktop`),
  ]);
  const p = props(dm.output), ids = sessions.output.split('\n').map(l => l.trim().split(/\s+/)[0]).filter(id => /^[A-Za-z0-9]+$/.test(id || ''));
  let graphical = [];
  if (ids.length) {
    const r = await exec('loginctl', ['show-session', ...ids, '--property=Type', '--property=Scope', '--property=Name', '--property=Active']);
    graphical = (r.output ? r.output.split(/\n{2,}/) : []).map(props).filter(s => GRAPHICAL.has(s.Type));
  }
  const scopes = graphical.map(s => s.Scope).filter(Boolean), hasUser = graphical.some(s => s.Name === os.userInfo().username);
  const [scopeMem, userMem] = await Promise.all([
    scopes.length ? exec('systemctl', ['show', ...scopes, '--property=MemoryCurrent']).then(r => sumMem(r.output)) : 0,
    hasUser ? (async () => {
      const apps = (await exec('systemctl', ['--user', 'list-units', '--type=scope', '--state=running', '--no-legend', '--plain'])).output.split('\n').map(l => l.trim().split(/\s+/)[0]).filter(desktopScope);
      const r = await exec('systemctl', ['--user', 'show', 'session.slice', ...apps, '--property=MemoryCurrent']);
      return sumMem(r.output);
    })() : 0,
  ]);
  const memory = bytes(p.MemoryCurrent) + scopeMem + userMem;
  return {installed: p.LoadState === 'loaded', manager: p.Id || null, running: p.ActiveState === 'active', state: p.ActiveState || 'unknown',
    bootDefault: def.output || 'unknown', bootsToDesktop: def.output === 'graphical.target',
    sessions: graphical.map(s => ({user: s.Name, type: s.Type, active: s.Active === 'yes'})),
    memory: p.ActiveState === 'active' ? memory : null, control, setupCommand: config.setupCommand};
}

export async function getDesktop(force = false) {
  if (!force && cached.value && Date.now() - cached.at < 5000) return cached.value;
  if (!force && inflight) return inflight;
  const run = readDesktop().then(value => { cached = {at: Date.now(), value}; return value; });
  if (force) return run;
  inflight = run.finally(() => { inflight = null; });
  return inflight;
}

export async function desktopAction(action) {
  if (!['on', 'off'].includes(action)) throw Error('Unsupported desktop action');
  cached = {at: 0, value: null};
  const state = await getDesktop(true);
  if (!state.installed) throw Error('No desktop (display manager) is installed on this machine');
  if (!state.control) throw Error('Turning the desktop on or off needs the updated admin setup. Run: ' + config.setupCommand);
  const result = await exec('sudo', ['-n', config.powerHelper, 'desktop', action], 120000);
  if (!result.ok) throw Error(result.error || `Could not turn the desktop ${action}`);
  return {output: action === 'off' ? 'Desktop turned off; the server boots without it from now on' : 'Desktop is starting; the server boots to it from now on', desktop: await getDesktop(true)};
}
