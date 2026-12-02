import {execFile} from 'node:child_process';
import assert from 'node:assert/strict';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';

const systemCommands = ['tailscale', 'systemctl', 'loginctl', 'sudo', 'systemd-run', 'journalctl'];
const execFileAsync = promisify(execFile);
const toolPaths = new Map(await Promise.all(
  ['bash', 'node', 'git', 'cp', 'mkdir', 'cat', 'sed', 'grep', 'awk', 'dirname', 'readlink', 'uname', 'seq', 'sleep', 'chmod', 'mv', 'rm', 'env', 'printf', 'install'].map(async tool => {
    const {stdout} = await execFileAsync('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool]).catch(() => ({stdout: ''}));
    return [tool, stdout.trim()];
  })
).then(entries => entries.filter(([, target]) => path.isAbsolute(target))));

const origin = 'https://home.test.ts.net:8443';
const oldTarget = 'http://127.0.0.1:8787';
const permissionError = 'sending serve config: 401 Unauthorized: must be root to serve a Unix socket';
const startRecovery = '--- Homebase 2.0 needs a one-time sudo step ---';
const serveStatus = Proxy => JSON.stringify({Web: {'home.test.ts.net:8443': {Handlers: {'/': {Proxy}}}}});
const denied = {STUB_SERVE_EXIT: '1', STUB_SERVE_STDERR: permissionError, STUB_SUDO_N_EXIT: '1', STUB_SUDO_STDERR: 'sudo: a password is required'};

const stub = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const [command, ...args] = process.argv.slice(1);
const name = path.basename(command);
const env = process.env;
fs.appendFileSync(env.STUB_LOG, JSON.stringify({
  command: name, args, copied: fs.existsSync(env.STUB_COPIED),
  unit: fs.existsSync(env.STUB_UNIT) ? fs.readFileSync(env.STUB_UNIT, 'utf8') : null,
}) + '\\n');
const reply = (output = '', error = '', code = 0) => {
  if (output) fs.writeSync(1, output + '\\n');
  if (error) fs.writeSync(2, error + '\\n');
  process.exit(Number(code));
};
switch (name + ' ' + args.join(' ')) {
  case 'id -u': reply('1000'); break;
  case 'systemctl --user show-environment':
  case 'systemctl --user daemon-reload':
  case 'systemctl --user enable homebase.service': reply(); break;
  case 'systemctl --user show homebase.service -p Environment --value': reply(env.STUB_UNIT_ENV); break;
  case 'systemctl --user restart homebase.service': reply('', env.STUB_RESTART_STDERR ?? 'stubbed restart failure', 1); break;
  case 'loginctl show-user hb-test -p Linger --value': reply('yes'); break;
  case 'tailscale serve status --json': reply(env.STUB_SERVE_STATUS); break;
  case 'tailscale status --json':
    reply(JSON.stringify({Self: {DNSName: 'home.test.ts.net.', UserID: 1}, User: {1: {LoginName: 'cli@example.test'}}})); break;
  case 'tailscale version': reply('1.80.3\\n  test build'); break;
}
if (name === 'tailscale' && args.slice(0, 3).join(' ') === 'serve --bg --https=8443' && args[3]?.startsWith('unix:')) {
  reply('', env.STUB_SERVE_STDERR, env.STUB_SERVE_EXIT);
}
if (name === 'sudo' && args.slice(0, 5).join(' ') === '-n tailscale serve --bg --https=8443' && args[5]?.startsWith('unix:')) {
  reply('', env.STUB_SUDO_STDERR, env.STUB_SUDO_N_EXIT ?? 1);
}
reply('', 'unexpected stub call: ' + [name, ...args].join(' '), 97);
`;

function installerTest(name, run) {
  test(name, {skip: !toolPaths.has('bash') || !toolPaths.has('git') ? 'requires bash and git' : false}, async t => {
    const root = mkdtempSync(path.join(tmpdir(), 'hb-install-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const dir = name => {
      const target = path.join(root, name);
      mkdirSync(target, {recursive: true});
      return target;
    };
    const stubBin = dir('stubs'), toolsBin = dir('tools');
    for (const [tool, target] of toolPaths) symlinkSync(target, path.join(toolsBin, tool));
    for (const command of [...systemCommands, 'id']) writeFileSync(path.join(stubBin, command), stub, {mode: 0o700});
    const home = dir('home'), xdg = dir('xdg'), runtime = dir('run'), prefix = dir('prefix');
    const config = path.join(dir('xdg/homebase'), 'config.json');
    const unit = path.join(dir('xdg/systemd/user'), 'homebase.service');
    const src = dir('source'), log = path.join(root, 'calls.jsonl');
    for (const file of ['install.sh', 'uninstall.sh', 'config.example.json']) {
      copyFileSync(new URL('../' + file, import.meta.url), path.join(src, file));
    }
    for (const file of ['dist/index.html', 'server/index.mjs', 'system/install-power.py']) {
      writeFileSync(path.join(dir(path.join('source', path.dirname(file))), path.basename(file)), 'new release\n');
    }

    const env = {
      PATH: [stubBin, toolsBin].join(path.delimiter), HOME: home, USER: 'hb-test', XDG_CONFIG_HOME: xdg, XDG_RUNTIME_DIR: runtime,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test',
      STUB_LOG: log, STUB_UNIT: unit, STUB_COPIED: path.join(prefix, 'server/index.mjs'), STUB_SERVE_STATUS: serveStatus(oldTarget),
    };
    const exec = async (tool, args, extraEnv) => {
      const options = {cwd: src, env: {...env, ...extraEnv}, timeout: 10000};
      try {
        const {stdout, stderr} = await execFileAsync(tool, args, options);
        return {status: 0, stdout, output: stdout + stderr};
      } catch (e) {
        if (typeof e.code !== 'number') throw e;
        return {status: e.code, stdout: e.stdout, output: e.stdout + e.stderr};
      }
    };
    const git = async (...args) => {
      const result = await exec('git', args);
      assert.equal(result.status, 0, result.output);
      return result.stdout.trim();
    };
    const install = async (scenario, args = ['--prefix', prefix, '--no-start'], {fromUpdater = false} = {}) => {
      let result;
      if (fromUpdater) {
        const updateLog = path.join(dir('home/.local/state/homebase'), 'update.log');
        result = await exec('bash', ['-c', 'exec >>"$1" 2>&1; shift; exec bash install.sh "$@"', 'updater', updateLog, ...args], scenario);
        result.output = readFileSync(updateLog, 'utf8');
      } else {
        result = await exec('bash', ['install.sh', ...args], scenario);
      }
      const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      return {...result, calls};
    };
    await run({install, git, config, readConfig: () => JSON.parse(readFileSync(config, 'utf8')), unit, prefix, src, socket: path.join(runtime, 'homebase/serve.sock')});
  });
}

const migrationAttempts = calls => calls.filter(({command, args}) => command === 'sudo' || command === 'tailscale' && args[0] === 'serve' && args[1] === '--bg');
const configWithOrigin = config => writeFileSync(config, JSON.stringify({port: 8787, tailscale: {origin}}));
const assertRecovery = result => {
  assert.equal(result.status, 1, result.output);
  assert.ok(result.output.includes(startRecovery), result.output);
  assert.ok(result.output.includes('\n--- end ---'), result.output);
  assert.match(result.output, /private socket/);
  assert.doesNotMatch(result.output, /set --operator/);
  assert.ok(!result.calls.some(({command, args}) => command === 'systemctl' && args.includes('restart')));
};

installerTest('local-only setup writes the unit without invoking Tailscale', async ({install, unit}) => {
  const result = await install({STUB_UNIT_ENV: 'OTHER="HOMEBASE_TAILSCALE_ORIGIN=https://unrelated.ts.net"'});
  assert.equal(result.status, 0, result.output);
  assert.match(readFileSync(unit, 'utf8'), /Description=Homebase server dashboard/);
  assert.ok(!result.calls.some(({command}) => command === 'tailscale'));
});

installerTest('migrates a quoted drop-in origin before copying files or replacing the unit', async ({install, readConfig, unit, socket}) => {
  const oldUnit = '# installed before the upgrade\n';
  writeFileSync(unit, oldUnit);
  const result = await install({STUB_UNIT_ENV: `OTHER="has spaces" "HOMEBASE_TAILSCALE_ORIGIN=${origin}" HOMEBASE_TAILSCALE_LOGIN="drop-in@example.test"`});
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, {socket});
  assert.deepEqual(migrationAttempts(result.calls), [
    {command: 'tailscale', args: ['serve', '--bg', '--https=8443', 'unix:' + socket], copied: false, unit: oldUnit},
  ]);
});

installerTest('falls back to passwordless sudo and retains a configured socket', async ({install, config, readConfig}) => {
  const socket = '/custom/path/serve.sock';
  writeFileSync(config, JSON.stringify({port: 8787, tailscale: {origin, socket}}));
  const result = await install({...denied, STUB_SUDO_N_EXIT: '0', STUB_SUDO_STDERR: '', STUB_SERVE_STATUS: serveStatus(oldTarget + '/')});
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, {origin, socket});
  assert.deepEqual(migrationAttempts(result.calls).map(({command, args}) => [command, ...args]), [
    ['tailscale', 'serve', '--bg', '--https=8443', 'unix:' + socket],
    ['sudo', '-n', 'tailscale', 'serve', '--bg', '--https=8443', 'unix:' + socket],
  ]);
});

installerTest('permission failure leaves the prefix, config, unit and running service untouched', async ({install, config, unit, prefix}) => {
  configWithOrigin(config);
  const oldConfig = readFileSync(config, 'utf8');
  const oldUnit = '# installed before the upgrade\n';
  writeFileSync(unit, oldUnit);
  const result = await install(denied, ['--prefix', prefix]);
  assertRecovery(result);
  assert.deepEqual(readdirSync(prefix), []);
  assert.equal(readFileSync(config, 'utf8'), oldConfig);
  assert.equal(readFileSync(unit, 'utf8'), oldUnit);
  assert.ok(result.output.includes(permissionError), result.output);
  assert.ok(result.output.includes(denied.STUB_SUDO_STDERR), result.output);
  assert.match(result.output, /re-run the downloaded installer .*terminal/i);
  assert.deepEqual(migrationAttempts(result.calls).map(({command}) => command), ['tailscale', 'sudo']);
  assert.ok(!result.calls.some(({command, args}) => command === 'tailscale' && args[0] === 'version'));
});

async function fastForward(git, src) {
  await git('init', '--quiet', '--template=', '--initial-branch=main');
  await git('add', '.');
  const previous = await git('commit-tree', await git('write-tree'), '-m', 'fixture before upgrade');
  await git('update-ref', 'refs/heads/main', previous);
  writeFileSync(path.join(src, 'server/index.mjs'), 'upgraded release\n');
  await git('add', 'server/index.mjs');
  const tree = await git('write-tree');
  const upgraded = await git('commit-tree', tree, '-p', previous, '-m', 'fixture release');
  await git('update-ref', 'refs/heads/release', upgraded);
  await git('reset', '--hard', previous);
  await git('config', 'branch.main.remote', '.');
  await git('config', 'branch.main.merge', 'refs/heads/release');
  await git('pull', '--ff-only');
  assert.equal(await git('rev-parse', 'ORIG_HEAD'), previous);
  return {previous, upgraded, tree};
}

installerTest('a failed non-interactive git upgrade rolls back a fast-forward', async ({install, config, git, src}) => {
  configWithOrigin(config);
  const {previous} = await fastForward(git, src);
  const result = await install(denied, ['--in-place'], {fromUpdater: true});
  assertRecovery(result);
  assert.equal(await git('rev-parse', 'HEAD'), previous);
  assert.equal(readFileSync(path.join(src, 'server/index.mjs'), 'utf8'), 'new release\n');
  assert.match(result.output, /git pull --ff-only && \.\/install\.sh --in-place --tailscale/);
});

installerTest('a failed git upgrade leaves HEAD alone when ORIG_HEAD is not an ancestor', async ({install, config, git, src}) => {
  configWithOrigin(config);
  const {upgraded, tree} = await fastForward(git, src);
  const unrelated = await git('commit-tree', tree, '-m', 'unrelated fixture');
  await git('update-ref', 'ORIG_HEAD', unrelated);
  const result = await install(denied, ['--in-place'], {fromUpdater: true});
  assertRecovery(result);
  assert.equal(await git('rev-parse', 'HEAD'), upgraded);
  assert.match(result.output, /files on disk are already the new version.*service was not restarted/);
});

installerTest('a manual non-interactive run leaves its fast-forwarded checkout alone', async ({install, config, git, src}) => {
  configWithOrigin(config);
  const {upgraded} = await fastForward(git, src);
  const result = await install(denied, ['--in-place']);
  assertRecovery(result);
  assert.equal(await git('rev-parse', 'HEAD'), upgraded);
});

installerTest('an existing socket target needs no mutation, including with --tailscale', async ({install, config, prefix, socket}) => {
  configWithOrigin(config);
  const result = await install({STUB_SERVE_STATUS: serveStatus('unix:' + socket)}, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(migrationAttempts(result.calls), []);
});

installerTest('--tailscale points Serve at the socket even without a legacy TCP target', async ({install, readConfig, prefix, socket}) => {
  const result = await install({STUB_SERVE_STATUS: '{}'}, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, {origin, login: 'cli@example.test', socket});
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + socket]]);
});

installerTest('non-permission failure includes the Tailscale version and upgrade advice', async ({install, config}) => {
  configWithOrigin(config);
  const error = 'unsupported proxy target';
  const result = await install({...denied, STUB_SERVE_STDERR: error});
  assertRecovery(result);
  assert.ok(result.output.includes(error), result.output);
  assert.match(result.output, /1\.80\.3\s+test build/);
  assert.match(result.output, /upgrade Tailscale/i);
  assert.ok(result.calls.some(({command, args}) => command === 'tailscale' && args[0] === 'version'));
});

installerTest('post-migration restart failure prints how to restore the TCP target', async ({install, config, prefix}) => {
  configWithOrigin(config);
  const result = await install({STUB_RESTART_STDERR: 'restart failed'}, ['--prefix', prefix]);
  assert.equal(result.status, 1, result.output);
  assert.ok(result.output.includes('tailscale serve --bg --https=8443 ' + oldTarget), result.output);
  const [serve] = migrationAttempts(result.calls);
  const restart = result.calls.find(({command, args}) => command === 'systemctl' && args.includes('restart'));
  assert.equal(serve.copied, false);
  assert.equal(restart.copied, true);
  assert.ok(result.calls.indexOf(serve) < result.calls.indexOf(restart));
});
