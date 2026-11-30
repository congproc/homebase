// Optional dashboard feature detection and config overrides.
import {AGENTS} from './agents.mjs';

export const FEATURE_IDS = ['docker', 'tmux', 'ai', 'traffic', 'energy', 'gpu'];
export const parseOverrides = v => v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k, b]) => FEATURE_IDS.includes(k) && typeof b === 'boolean')) : {};

export const resolveFeatures = (detected, overrides = {}) => Object.fromEntries(FEATURE_IDS.map(id => {
  const d = detected[id] || {detected: false, reason: 'Not detected'}, forced = typeof overrides[id] === 'boolean';
  return [id, {on: forced ? overrides[id] : !!d.detected, detected: !!d.detected, forced, reason: d.reason}];
}));

const list = n => n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n.at(-1)}` : n[0];
export function detectFeatures({which, containers, ollamaOnline, gpu, sites, plugHost}) {
  const ai = AGENTS.filter(a => a.bins.some(b => which[b]) || (a.name === 'ollama' && ollamaOnline)).map(a => a.label);
  const gpus = gpu?.available ? gpu.items || [] : [];
  return {
    docker: {detected: which.docker, reason: !which.docker ? 'Docker is not installed' : containers.available ? 'Docker is installed' : `Docker is installed but not usable: ${containers.error || 'no answer'}`},
    tmux: {detected: which.tmux, reason: which.tmux ? 'tmux is installed' : 'tmux is not installed'},
    ai: {detected: ai.length > 0, reason: ai.length ? `${list(ai)} found` : `No AI agents found (looked for ${AGENTS.map(a => a.label).join(', ')})`},
    traffic: {detected: sites > 0, reason: sites ? `${sites} site${sites === 1 ? '' : 's'} configured` : 'No sites under "traffic.sites" in the config'},
    energy: {detected: !!plugHost, reason: plugHost ? `Tapo plug at ${plugHost}` : 'No smart plug under "energy.tapo" in the config'},
    gpu: {detected: gpus.length > 0, reason: gpus.length ? list(gpus.map(g => g.name)) : 'No supported GPU found'},
  };
}
