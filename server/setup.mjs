import {execFile} from 'node:child_process';
import {mkdir, readFile, rename, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {passwordRetryAfter, verifyOwnPassword} from './machine.mjs';
import {forgetSudoCache, sudoAllows} from './sudo.mjs';

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function defaultExec(bin, args, {input, timeout = 30000} = {}) {
  return new Promise(resolve => {
    const child = execFile(bin, args, {timeout, maxBuffer: 2 * 1024 * 1024}, (err, out, stderr) => {
      resolve({
        ok: !err,
        output: (out || '').trim(),
        error: err ? (err.code === 'ENOENT' ? 'Not installed' : (stderr || '').trim() || err.message) : undefined,
      });
    });
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

async function readConfigObject(configPath) {
  try {
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function writeConfigObject(configPath, data) {
  await mkdir(path.dirname(configPath), {recursive: true, mode: 0o700});
  const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', {mode: 0o600});
  await rename(tmp, configPath);
}

function parsePort(origin) {
  if (typeof origin !== 'string') return 8443;
  try {
    const url = new URL(origin);
    if (url.protocol === 'https:') return Number(url.port) || 443;
  } catch {}
  return 8443;
}

function parseTailscaleInfo(statusRaw, serveRaw, socketPath) {
  let host = null;
  let login = null;
  let loggedIn = false;
  try {
    const st = JSON.parse(statusRaw);
    const rawHost = typeof st?.Self?.DNSName === 'string' ? st.Self.DNSName.toLowerCase().replace(/\.$/, '') : '';
    const labels = rawHost.split('.');
    if (rawHost && labels.length >= 3 && labels.every(l => LABEL_RE.test(l))) host = rawHost;
    const user = st?.User?.[st?.Self?.UserID];
    if (typeof user?.LoginName === 'string' && user.LoginName) login = user.LoginName;
    loggedIn = Boolean(host && login);
  } catch {}

  let serveConfigured = false;
  let servePort = null;
  try {
    const sv = JSON.parse(serveRaw || '{}');
    const target = `unix:${socketPath}`;
    for (const [hostPort, entry] of Object.entries(sv?.Web || {})) {
      const handlers = entry?.Handlers || {};
      const proxies = Object.values(handlers).map(h => h?.Proxy);
      if (proxies.includes(target)) {
        serveConfigured = true;
        const m = hostPort.match(/:(\d+)$/);
        if (m) servePort = Number(m[1]);
        break;
      }
    }
  } catch {}

  return {host, login, loggedIn, serveConfigured, servePort};
}

function sanitizeSudoError(message, password) {
  if (!message) return 'Setup failed';
  let text = String(message).replace(/[\r\n]+/g, ' ').trim();
  if (password && text.includes(password)) text = 'Setup failed';
  if (/incorrect password|sorry, try again/i.test(text)) return 'Incorrect password';
  return text.slice(0, 240);
}

export function createSetup({
  root,
  configPath,
  socketPath,
  powerHelper = '/usr/local/sbin/homebase-power',
  username = os.userInfo().username,
  verifyPassword = verifyOwnPassword,
  exec = defaultExec,
  checkPowerReady = () => sudoAllows(`${powerHelper} machine`),
  clearSudoCache = forgetSudoCache,
  getRootIntegration = async () => ({installed: false, outdated: []}),
  getCurrentTailscale = () => ({origin: undefined, login: undefined}),
  onTailscaleConfigured = async () => {},
  getFleetOrigins = () => [],
  getPairingUrl = () => null,
  getRetryAfter = passwordRetryAfter,
}) {
  let active = Promise.resolve();
  const serialize = fn => {
    const job = active.then(fn);
    active = job.catch(() => {});
    return job;
  };

  async function inspectTailscale() {
    const current = getCurrentTailscale();
    const statusRes = await exec('tailscale', ['status', '--json'], {timeout: 6000});
    if (!statusRes.ok) {
      const missing = statusRes.error === 'Not installed';
      return {
        installed: !missing,
        loggedIn: false,
        host: null,
        login: null,
        serveConfigured: false,
        origin: current.origin ?? null,
        port: parsePort(current.origin),
        ready: false,
        error: missing ? 'Tailscale is not installed on this machine.' : 'Tailscale is not running or not signed in.',
      };
    }
    const serveRes = await exec('tailscale', ['serve', 'status', '--json'], {timeout: 6000});
    const parsed = parseTailscaleInfo(statusRes.output, serveRes.ok ? serveRes.output : '{}', socketPath);
    const port = parsed.servePort ?? parsePort(current.origin);
    const expectedOrigin = parsed.host ? (port === 443 ? `https://${parsed.host}` : `https://${parsed.host}:${port}`) : null;
    const ready = Boolean(parsed.loggedIn && parsed.serveConfigured && current.origin && current.login);

    return {
      installed: true,
      loggedIn: parsed.loggedIn,
      host: parsed.host,
      login: parsed.login,
      serveConfigured: parsed.serveConfigured,
      origin: current.origin ?? expectedOrigin,
      port,
      ready,
      error: parsed.loggedIn ? null : 'Sign in to Tailscale on this machine with a personal account.',
    };
  }

  async function status() {
    const [rootInt, powerReady, tailscale] = await Promise.all([
      getRootIntegration().catch(() => ({installed: false, outdated: []})),
      checkPowerReady().catch(() => false),
      inspectTailscale(),
    ]);
    const outdated = Array.isArray(rootInt?.outdated) ? rootInt.outdated : [];
    const installed = Boolean(rootInt?.installed || powerReady);
    return {
      username,
      retryAfter: getRetryAfter(),
      power: {
        installed,
        outdated,
        ready: Boolean(powerReady && outdated.length === 0),
      },
      tailscale,
      fleet: {
        origins: [...getFleetOrigins()],
        endpoint: tailscale.origin,
        pairingUrl: getPairingUrl(),
      },
    };
  }

  async function runPowerSetup(password) {
    await verifyPassword(password);
    const script = path.join(root, 'system', 'install-power.py');
    const res = await exec('sudo', ['-S', '-k', '-p', '', 'python3', script, '--user', username], {
      input: `${password}\n`,
      timeout: 45000,
    });
    if (!res.ok) throw new Error(sanitizeSudoError(res.error, password));
    clearSudoCache();
    return status();
  }

  async function runTailscaleSetup(password) {
    const ts = await inspectTailscale();
    if (!ts.installed) throw new Error('Tailscale is not installed on this machine.');
    if (!ts.loggedIn || !ts.host || !ts.login) throw new Error('Sign in to Tailscale on this machine first.');

    const port = ts.port || 8443;
    const origin = port === 443 ? `https://${ts.host}` : `https://${ts.host}:${port}`;
    const serveArgs = ['serve', '--bg', `--https=${port}`, `unix:${socketPath}`];

    if (!ts.serveConfigured) {
      const direct = await exec('tailscale', serveArgs, {timeout: 15000});
      if (!direct.ok) {
        if (!password) {
          throw new Error('Enter your server account password to enable Tailscale remote access.');
        }
        await verifyPassword(password);
        const elevated = await exec('sudo', ['-S', '-k', '-p', '', 'tailscale', ...serveArgs], {
          input: `${password}\n`,
          timeout: 25000,
        });
        if (!elevated.ok) throw new Error(sanitizeSudoError(elevated.error, password));
      }
    }

    const file = await readConfigObject(configPath);
    const tailscaleCfg = file.tailscale && typeof file.tailscale === 'object' && !Array.isArray(file.tailscale)
      ? {...file.tailscale}
      : {};
    tailscaleCfg.origin = origin;
    tailscaleCfg.login = ts.login;
    tailscaleCfg.socket = socketPath;
    await writeConfigObject(configPath, {...file, tailscale: tailscaleCfg});

    await onTailscaleConfigured({origin, login: ts.login});
    return status();
  }

  return {
    status,
    run: payload => serialize(async () => {
      const action = payload?.action;
      const password = typeof payload?.password === 'string' ? payload.password : '';
      if (action === 'power') return runPowerSetup(password);
      if (action === 'tailscale') return runTailscaleSetup(password);
      throw new Error('Unsupported setup action');
    }),
  };
}
