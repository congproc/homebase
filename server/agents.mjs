// AI agent registry and PATH binary lookup.
import {access, constants} from 'node:fs/promises';
import {delimiter, join} from 'node:path';

export const AGENTS = [
  {name: 'claude', label: 'Claude Code', bins: ['claude'], comm: /claude/i, launch: true},
  {name: 'codex', label: 'Codex', bins: ['codex'], comm: /codex/i, launch: true},
  {name: 'antigravity', label: 'Antigravity', bins: ['agy', 'antigravity'], comm: /^(agy|antigravity)$/i, launch: true},
  {name: 'ollama', label: 'Ollama', bins: ['ollama'], comm: /ollama/i, launch: false},
];
export const agentByName = name => AGENTS.find(a => a.name === name);
export const LAUNCHABLE = AGENTS.filter(a => a.launch).map(a => a.name);

export async function findOnPath(bin, path = process.env.PATH || '') {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, bin);
    try { await access(file, constants.X_OK); return file; } catch {}
  }
  return null;
}

let cache = {at: 0, value: null};
export async function locateTools(extra = []) {
  if (cache.value && Date.now() - cache.at < 60000) return cache.value;
  const names = [...new Set([...AGENTS.flatMap(a => a.bins), ...extra])];
  const found = await Promise.all(names.map(n => findOnPath(n)));
  cache = {at: Date.now(), value: Object.fromEntries(names.map((n, i) => [n, found[i]]))};
  return cache.value;
}
export const forgetTools = () => { cache = {at: 0, value: null}; };
export const agentBinary = (agent, tools) => agent.bins.map(b => tools[b]).find(Boolean) || null;
export const agentSnapshot = (processes, tools) => AGENTS.map(a => ({name: a.name, installed: !!agentBinary(a, tools), processes: processes.filter(p => a.comm.test(p.name))}));
