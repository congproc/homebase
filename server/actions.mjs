// Control actions for tmux sessions, hosted services, and AI agents (no shell).
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import os from 'node:os';
import {getPowerState} from './services.mjs';
import {manageService, MANAGE_ACTIONS} from './service-manage.mjs';
import {config} from './config.mjs';
import {agentBinary, agentByName, locateTools} from './agents.mjs';

const exec = (bin, args, timeout = 30000) => new Promise(resolve => execFile(bin, args, {timeout, maxBuffer: 1024 * 1024}, (e, out, err) =>
  resolve({ok: !e, output: out.trim(), error: e ? (e.code === 'ENOENT' ? 'Not installed' : err.trim() || e.message) : undefined})));

export const SESSION_NAME = /^[a-zA-Z0-9_-]{1,40}$/;
const SELF = 'user:homebase.service';

export async function tmuxNew(name, command) {
  const args = ['new-session', '-d', '-s', name, '-c', os.homedir(), ...(command ? [command] : [])];
  const scoped = await exec('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--unit', `homebase-tmux-${name}-${Date.now()}`, 'tmux', ...args]);
  return scoped.ok || /duplicate session/i.test(scoped.error || '') ? scoped : exec('tmux', args);
}
export const tmuxKill = name => exec('tmux', ['kill-session', '-t', `=${name}`]);

export async function serviceAction(id, action) {
  if (!['start', 'stop', 'restart', ...MANAGE_ACTIONS].includes(action)) throw Error('Unsupported service action');
  const state = await getPowerState(true), service = state.services.find(s => s.id === id);
  if (!service) throw Error('Unknown hosted service');
  if (MANAGE_ACTIONS.includes(action)) { const out = await manageService(service, action, {serviceManage: state.serviceManage}); await getPowerState(true); return out; }
  if (service.manual) throw Error('This service is not managed by systemd');
  if (id === SELF && action === 'stop') throw Error('Stopping Homebase would shut down this dashboard. Use restart instead.');
  let result;
  if (service.scope === 'user') {
    const noBlock = id === SELF || service.type === 'oneshot';
    result = await exec('systemctl', ['--user', ...(noBlock ? ['--no-block'] : []), action, service.unit]);
  } else {
    result = await exec('sudo', ['-n', config.powerHelper, 'service', action, service.unit], 45000);
    if (!result.ok && /password|authentication|not allowed|may not run/i.test(result.error || '')) throw Error('System services need the admin setup. Run: ' + config.setupCommand);
  }
  if (!result.ok) throw Error(result.error || `Could not ${action} ${service.unit}`);
  await getPowerState(true);
  return {output: service.type === 'oneshot' && action === 'start' ? `${service.name}: run started` : `${service.name}: ${action} requested`};
}

export async function stopAgent(snapshot, name, pid) {
  const agent = snapshot.agents.find(a => a.name === name), spec = agentByName(name);
  if (!agent || !spec?.launch) throw Error('Unknown agent');
  const targets = pid === undefined ? agent.processes : agent.processes.filter(p => p.pid === pid);
  if (!targets.length) throw Error('No matching running process');
  let stopped = 0;
  for (const p of targets) {
    const comm = await readFile(`/proc/${p.pid}/comm`, 'utf8').then(s => s.trim()).catch(() => null);
    if (!comm || !spec.comm.test(comm)) continue;
    try { process.kill(p.pid, 'SIGTERM'); stopped++; } catch {}
  }
  if (!stopped) throw Error('Process already exited');
  return {output: `Sent stop signal to ${stopped} ${name} process${stopped === 1 ? '' : 'es'}`};
}

export async function startAgent(snapshot, name) {
  const spec = agentByName(name);
  if (!spec?.launch) throw Error('Unknown agent');
  const binary = agentBinary(spec, await locateTools());
  if (!binary) throw Error(`${spec.label} is not installed`);
  const taken = new Set(snapshot.sessions.items.map(s => s.name));
  let session = name;
  for (let i = 2; taken.has(session); i++) session = `${name}-${i}`;
  const result = await tmuxNew(session, binary);
  if (!result.ok) throw Error(result.error || `Could not start ${spec.label}`);
  return {output: session, session};
}
