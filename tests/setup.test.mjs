import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createSetup} from '../server/setup.mjs';

const socketPath = '/run/user/1000/homebase/serve.sock';
const tsStatusJson = JSON.stringify({
  Self: {DNSName: 'box.tail7113f8.ts.net.', UserID: 7},
  User: {7: {LoginName: 'owner@example.com'}},
});

test('power setup verifies password first, invokes fixed sudo command with -S -k, and clears sudo cache', async t => {
  const calls = [];
  let cleared = 0;
  let powerReady = false;
  const setup = createSetup({
    root: '/opt/homebase',
    configPath: '/tmp/unused.json',
    socketPath,
    username: 'alice',
    verifyPassword: async pwd => {
      if (pwd !== 'good-pass') throw new Error('Incorrect password (4 attempts left)');
    },
    exec: async (bin, args, opts) => {
      calls.push({bin, args, input: opts?.input});
      if (bin === 'sudo') { powerReady = true; return {ok: true, output: 'ok'}; }
      return {ok: false, output: '', error: 'Not installed'};
    },
    checkPowerReady: async () => powerReady,
    clearSudoCache: () => { cleared++; },
    getRootIntegration: async () => ({installed: powerReady, outdated: []}),
  });

  await assert.rejects(() => setup.run({action: 'power', password: 'wrong'}), /Incorrect password/);
  assert.equal(calls.filter(c => c.bin === 'sudo').length, 0);

  const result = await setup.run({action: 'power', password: 'good-pass'});
  assert.equal(result.power.ready, true);
  assert.equal(cleared, 1);
  const sudoCall = calls.find(c => c.bin === 'sudo');
  assert.deepEqual(sudoCall.args, ['-S', '-k', '-p', '', 'python3', '/opt/homebase/system/install-power.py', '--user', 'alice']);
  assert.equal(sudoCall.input, 'good-pass\n');

  // Password must never leak into error output
  const leaky = createSetup({
    root: '/opt/homebase',
    configPath: '/tmp/unused.json',
    socketPath,
    username: 'alice',
    verifyPassword: async () => {},
    exec: async () => ({ok: false, output: '', error: 'failed with secret-pwd'}),
  });
  await assert.rejects(() => leaky.run({action: 'power', password: 'secret-pwd'}), err => {
    assert.equal(err.message.includes('secret-pwd'), false);
    return true;
  });
  t.diagnostic('verified password sanitization');
});

test('tailscale setup uses sudo when needed, writes config atomically with 0600, and hot-starts Serve', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-setup-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({port: 8787, access: {allowedOrigins: ['https://hub.tail7113f8.ts.net:8443']}}), {mode: 0o600});

  let serveConfigured = false;
  let live = {origin: undefined, login: undefined};
  const sudoCalls = [];

  const setup = createSetup({
    root: '/opt/homebase',
    configPath,
    socketPath,
    username: 'alice',
    verifyPassword: async pwd => { if (pwd !== 'pw123') throw new Error('Incorrect password'); },
    exec: async (bin, args) => {
      if (bin === 'tailscale' && args[0] === 'status') return {ok: true, output: tsStatusJson};
      if (bin === 'tailscale' && args[0] === 'serve' && args[1] === 'status') {
        return {
          ok: true,
          output: serveConfigured
            ? JSON.stringify({Web: {'box.tail7113f8.ts.net:8443': {Handlers: {'/': {Proxy: `unix:${socketPath}`}}}}})
            : '{}',
        };
      }
      if (bin === 'tailscale' && args[0] === 'serve') {
        return {ok: false, output: '', error: 'must be root to serve a Unix socket'};
      }
      if (bin === 'sudo') {
        sudoCalls.push(args);
        serveConfigured = true;
        return {ok: true, output: ''};
      }
      return {ok: false, output: '', error: 'unexpected'};
    },
    getCurrentTailscale: () => live,
    onTailscaleConfigured: async next => { live = next; },
  });

  // Missing password when sudo is required
  await assert.rejects(() => setup.run({action: 'tailscale'}), /Enter your server account password/);
  assert.equal(sudoCalls.length, 0);

  const after = await setup.run({action: 'tailscale', password: 'pw123'});
  assert.equal(after.tailscale.ready, true);
  assert.equal(after.tailscale.origin, 'https://box.tail7113f8.ts.net:8443');
  assert.deepEqual(sudoCalls[0], ['-S', '-k', '-p', '', 'tailscale', 'serve', '--bg', '--https=8443', `unix:${socketPath}`]);
  assert.deepEqual(live, {origin: 'https://box.tail7113f8.ts.net:8443', login: 'owner@example.com'});

  const saved = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(saved.tailscale, {
    origin: 'https://box.tail7113f8.ts.net:8443',
    login: 'owner@example.com',
    socket: socketPath,
  });
  assert.deepEqual(saved.access.allowedOrigins, ['https://hub.tail7113f8.ts.net:8443']);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
});
