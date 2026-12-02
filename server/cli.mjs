#!/usr/bin/env node
import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {config} from './config.mjs';
import {loadIdentity} from './identity.mjs';
import {buildPairingPayload, buildPairingUrl, parseHttpsOrigin} from './pair.mjs';
import {encodeQr, renderTerminalQr} from './qr.mjs';

function usage() {
  return [
    'Usage: homebase pair [--fleet-origin https://<host>[:port]] [--json] [--url-only]',
    '',
    'Generate a secret-free pairing QR code and URL for this Homebase host.',
    'Scan with your phone camera or paste the URL into Fleet -> Add machine.',
    '',
    'Options:',
    '  --fleet-origin ORIGIN  Preferred fleet page origin to embed in the pairing URL',
    '                         (defaults to first access.allowedOrigins entry, or this host).',
    '  --json                 Print machine-readable JSON payload (no QR).',
    '  --url-only             Print only the pairing URL.',
    '  -h, --help             Show this help.',
  ].join('\n');
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args[0];
  if (!command || command === '-h' || command === '--help') return {command: 'help'};
  if (command !== 'pair') return {command: 'unknown', value: command};

  let fleetOrigin;
  let json = false;
  let urlOnly = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') return {command: 'help'};
    if (arg === '--json') json = true;
    else if (arg === '--url-only') urlOnly = true;
    else if (arg === '--fleet-origin') {
      fleetOrigin = args[++i];
      if (!fleetOrigin) throw new Error('--fleet-origin requires an HTTPS origin');
    } else if (arg.startsWith('--fleet-origin=')) {
      fleetOrigin = arg.slice('--fleet-origin='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {command: 'pair', fleetOrigin, json, urlOnly};
}

export async function runPair({
  fleetOrigin,
  json = false,
  urlOnly = false,
  hostConfig = config,
  loadHostIdentity = () => loadIdentity({displayName: hostConfig.displayName}),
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

  const allowedOrigins = Array.isArray(hostConfig.access?.allowedOrigins) ? hostConfig.access.allowedOrigins : [];
  const targetOrigin = fleetOrigin ?? allowedOrigins[0] ?? endpoint;
  const pairingUrl = buildPairingUrl(payload, targetOrigin);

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
  if (targetOrigin !== endpoint && !allowedOrigins.includes(targetOrigin)) {
    lines.push(
      '',
      `Note: ${targetOrigin} is not yet in this host's access.allowedOrigins.`,
      `Add to ${hostConfig.configPath ?? '~/.config/homebase/config.json'} and restart Homebase:`,
      `  "access": {"allowedOrigins": ["${targetOrigin}"]}`,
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
    console.log(await runPair(parsed));
  } catch (error) {
    console.error(`error: ${error?.message ?? error}`);
    process.exit(1);
  }
}
