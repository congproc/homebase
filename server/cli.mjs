#!/usr/bin/env node
import {execFile} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {config, CONFIG_PATH} from './config.mjs';
import {mutateAllowedOriginsFile} from './fleet-origins.mjs';
import {loadIdentity} from './identity.mjs';
import {buildPairingPayload, buildPairingUrl, parseHttpsOrigin} from './pair.mjs';
import {encodeQr, renderTerminalQr} from './qr.mjs';

const execFileAsync = promisify(execFile);

function usage() {
  return [
    'Usage:',
    '  homebase pair [--fleet-origin ORIGIN] [--allow] [--json] [--url-only]',
    '  homebase allow <https-origin> [--no-restart]',
    '  homebase disallow <https-origin> [--no-restart]',
    '  homebase origins',
    '',
    'Commands:',
    '  pair      Generate a secret-free pairing QR code and URL for this host.',
    '            Pass --allow with --fleet-origin to allowlist that fleet origin',
    '            and restart Homebase in one step.',
    '  allow     Add an exact HTTPS fleet page origin to access.allowedOrigins.',
    '  disallow  Remove an origin from access.allowedOrigins.',
    '  origins   List configured access.allowedOrigins.',
    '',
    'Options:',
    '  --fleet-origin ORIGIN  Preferred fleet page origin to embed in the pairing URL',
    '                         (defaults to first access.allowedOrigins entry, or this host).',
    '  --allow                Also add the target fleet origin to access.allowedOrigins.',
    '  --no-restart           Update config.json without restarting homebase.service.',
    '  --json                 Print machine-readable JSON payload (no QR).',
    '  --url-only             Print only the pairing URL.',
    '  -h, --help             Show this help.',
  ].join('\n');
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args[0];
  if (!command || command === '-h' || command === '--help') return {command: 'help'};

  if (command === 'origins') {
    if (args.includes('-h') || args.includes('--help')) return {command: 'help'};
    const json = args.includes('--json');
    for (const arg of args.slice(1)) {
      if (arg !== '--json') throw new Error(`Unknown option: ${arg}`);
    }
    return {command: 'origins', json};
  }

  if (command === 'allow' || command === 'disallow') {
    let origin;
    let restart = true;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === '-h' || arg === '--help') return {command: 'help'};
      if (arg === '--no-restart') restart = false;
      else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`);
      else if (!origin) origin = arg;
      else throw new Error(`Unexpected argument: ${arg}`);
    }
    if (!origin) throw new Error(`${command} requires an exact https:// origin`);
    return {command, origin, restart};
  }

  if (command !== 'pair') return {command: 'unknown', value: command};

  let fleetOrigin;
  let json = false;
  let urlOnly = false;
  let allow = false;
  let restart = true;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') return {command: 'help'};
    if (arg === '--json') json = true;
    else if (arg === '--url-only') urlOnly = true;
    else if (arg === '--allow') allow = true;
    else if (arg === '--no-restart') restart = false;
    else if (arg === '--fleet-origin') {
      fleetOrigin = args[++i];
      if (!fleetOrigin) throw new Error('--fleet-origin requires an HTTPS origin');
    } else if (arg.startsWith('--fleet-origin=')) {
      fleetOrigin = arg.slice('--fleet-origin='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {command: 'pair', fleetOrigin, allow, restart, json, urlOnly};
}

async function defaultRestartService() {
  try {
    await execFileAsync('systemctl', ['--user', 'is-active', '--quiet', 'homebase.service'], {timeout: 5000});
  } catch {
    return false;
  }
  await execFileAsync('systemctl', ['--user', 'restart', 'homebase.service'], {timeout: 15000});
  return true;
}

export async function runOriginMutation({
  action,
  origin,
  restart = true,
  configPath = CONFIG_PATH,
  restartService = defaultRestartService,
}) {
  const result = await mutateAllowedOriginsFile(configPath, action, origin);
  let restarted = false;
  if (result.changed && restart) {
    try {
      restarted = await restartService();
    } catch {
      restarted = false;
    }
  }
  const verb = action === 'add' ? 'Allowed' : 'Removed';
  const suffix = !result.changed
    ? ' (already up to date)'
    : restarted
      ? ' and restarted Homebase.'
      : ' (restart Homebase if running: systemctl --user restart homebase).';
  return `${verb} ${result.origin}${suffix}`;
}

export async function runPair({
  fleetOrigin,
  allow = false,
  restart = true,
  json = false,
  urlOnly = false,
  hostConfig = config,
  configPath = CONFIG_PATH,
  loadHostIdentity = () => loadIdentity({displayName: hostConfig.displayName}),
  restartService = defaultRestartService,
} = {}) {
  const endpoint = parseHttpsOrigin(hostConfig.tailscale?.origin);
  if (!endpoint) {
    throw new Error('Tailscale HTTPS origin is not configured. Run install.sh --tailscale or set tailscale.origin in config.json.');
  }

  const identity = await loadHostIdentity();
  const payload = buildPairingPayload({
    hostId: identity.hostId,
    displayName: identity.displayName,
    endpoint,
  });

  let allowedOrigins = Array.isArray(hostConfig.access?.allowedOrigins) ? [...hostConfig.access.allowedOrigins] : [];
  const targetOrigin = fleetOrigin ?? allowedOrigins[0] ?? endpoint;
  const pairingUrl = buildPairingUrl(payload, targetOrigin);

  let allowedNote = null;
  if (allow && targetOrigin !== endpoint) {
    const mutated = await mutateAllowedOriginsFile(configPath, 'add', targetOrigin);
    allowedOrigins = [...mutated.origins];
    let restarted = false;
    if (mutated.changed && restart) {
      try { restarted = await restartService(); } catch {}
    }
    allowedNote = mutated.changed
      ? `Added ${targetOrigin} to access.allowedOrigins${restarted ? ' and restarted Homebase.' : '.'}`
      : `${targetOrigin} is already in access.allowedOrigins.`;
  }

  if (json) return JSON.stringify({...payload, fleetOrigin: targetOrigin, pairingUrl}, null, 2);
  if (urlOnly) return pairingUrl;

  const qr = encodeQr(pairingUrl);
  const lines = [
    renderTerminalQr(qr, {invert: true}),
    '',
    `Homebase pairing — ${payload.displayName}`,
    `  Endpoint: ${payload.endpoint}`,
    `  Host ID:  ${payload.hostId}`,
    `  Protocol: v${payload.protocol}`,
    `  URL:      ${pairingUrl}`,
  ];
  if (allowedNote) {
    lines.push('', allowedNote);
  } else if (targetOrigin !== endpoint && !allowedOrigins.includes(targetOrigin)) {
    lines.push(
      '',
      `Note: ${targetOrigin} is not yet in this host's access.allowedOrigins.`,
      `Run once to allow it:`,
      `  homebase allow ${targetOrigin}`,
    );
  }
  return lines.join('\n');
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.command === 'help') {
      console.log(usage());
      process.exit(0);
    }
    if (parsed.command === 'unknown') {
      console.error(`Unknown command: ${parsed.value}\n\n${usage()}`);
      process.exit(1);
    }
    if (parsed.command === 'origins') {
      const list = config.access.allowedOrigins;
      console.log(parsed.json ? JSON.stringify(list, null, 2) : list.length ? list.join('\n') : '(none)');
      process.exit(0);
    }
    if (parsed.command === 'allow' || parsed.command === 'disallow') {
      console.log(await runOriginMutation({
        action: parsed.command === 'allow' ? 'add' : 'remove',
        origin: parsed.origin,
        restart: parsed.restart,
      }));
      process.exit(0);
    }
    console.log(await runPair(parsed));
  } catch (error) {
    console.error(`error: ${error?.message ?? error}`);
    process.exit(1);
  }
}
