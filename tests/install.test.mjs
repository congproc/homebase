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
  ['bash', 'node', 'git', 'cp', 'mkdir', 'cat', 'sed', 'grep', 'awk', 'dirname', 'readlink', 'uname', 'seq', 'chmod', 'mv', 'rm', 'env', 'printf', 'install', 'setsid'].map(async tool => {
    const {stdout} = await execFileAsync('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool]).catch(() => ({stdout: ''}));
    return [tool, stdout.trim()];
  })
).then(entries => entries.filter(([, target]) => path.isAbsolute(target))));

const origin = 'https://home.test.ts.net:8443';
const oldTarget = 'http://127.0.0.1:8787';
const permissionError = 'sending serve config: 401 Unauthorized: must be root to serve a Unix socket';
const startRecovery = '--- Homebase 2.0 needs a one-time sudo step ---';
const startMigrationAbort = '--- Homebase cannot migrate Tailscale Serve ---';
const startServeWarning = '--- Homebase: check Tailscale Serve ---';
const verifyServeLine = 'Check that `tailscale serve status --json` works, then re-run the update.';
const portMismatchLine = (originPort, servePort, where) =>
  `Make the Tailscale origin port (${originPort}) match the Serve HTTPS port (${servePort}) in ${where}, then re-run the update.`;
const serveStatus = (Proxy, port = 8443) => JSON.stringify({Web: {
  [`home.test.ts.net:${port}`]: {Handlers: {'/': {Proxy}}},
}});
const denied = {STUB_SERVE_EXIT: '1', STUB_SERVE_STDERR: permissionError, STUB_SUDO_N_EXIT: '1', STUB_SUDO_STDERR: 'sudo: a password is required'};
const getCommand = 'curl -fsSL https://raw.githubusercontent.com/congproc/homebase/main/get.sh | bash';
const recoveryLine = command => `Open a terminal on the server and run: ${command} — it will ask for your sudo password.`;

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
  case 'systemctl --user restart homebase.service':
    reply('', env.STUB_RESTART_STDERR, env.STUB_RESTART_EXIT ?? 1); break;
  case 'loginctl show-user hb-test -p Linger --value': reply('yes'); break;
  case 'tailscale serve status --json': reply(env.STUB_SERVE_STATUS, env.STUB_SERVE_STATUS_STDERR, env.STUB_SERVE_STATUS_EXIT); break;
  case 'tailscale status --json':
    reply(JSON.stringify({Self: {DNSName: 'home.test.ts.net.', UserID: 1}, User: {1: {LoginName: 'cli@example.test'}}})); break;
  case 'tailscale version': reply('1.80.3\\n  test build'); break;
}
if (name === 'systemd-run' && env.STUB_UPDATE_OUTPUT) {
  const log = args[args.indexOf('homebase-update') + 1];
  fs.appendFileSync(log, fs.readFileSync(env.STUB_UPDATE_OUTPUT, 'utf8') + '\\nhomebase-update-exit=1\\n');
  reply();
}
const setsSocket = ([serve, background, port, target]) =>
  serve === 'serve' && background === '--bg' && /^--https=[0-9]+$/.test(port) && target?.startsWith('unix:');
if (name === 'tailscale' && setsSocket(args)) {
  reply('', env.STUB_SERVE_STDERR, env.STUB_SERVE_EXIT);
}
if (name === 'sudo' && args[0] === '-n' && args[1] === 'tailscale' && setsSocket(args.slice(2))) {
  reply('', env.STUB_SUDO_STDERR, env.STUB_SUDO_N_EXIT ?? 1);
}
if (name === 'sudo' && args[0] === 'tailscale' && setsSocket(args.slice(1))) {
  reply('', env.STUB_SUDO_PROMPT_STDERR, env.STUB_SUDO_PROMPT_EXIT ?? 1);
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
    writeFileSync(path.join(stubBin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', {mode: 0o700});
    const home = dir('home'), xdg = dir('xdg'), runtime = dir('run'), prefix = dir('prefix');
    const config = path.join(dir('xdg/homebase'), 'config.json');
    const unit = path.join(dir('xdg/systemd/user'), 'homebase.service');
    const src = dir('source'), log = path.join(root, 'calls.jsonl');
    for (const file of ['dist/index.html', 'server/index.mjs', 'system/install-power.py']) {
      writeFileSync(path.join(dir(path.join('source', path.dirname(file))), path.basename(file)), 'new release\n');
    }
    for (const file of ['install.sh', 'uninstall.sh', 'config.example.json', 'server/authz.mjs']) {
      copyFileSync(new URL('../' + file, import.meta.url), path.join(src, file));
    }

    const env = {
      PATH: [stubBin, toolsBin].join(path.delimiter), HOME: home, USER: 'hb-test', XDG_CONFIG_HOME: xdg, XDG_RUNTIME_DIR: runtime,
      HOMEBASE_INSTALL_INTERACTIVE: '0',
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
    const install = async (scenario, args = ['--prefix', prefix, '--no-start'],
      {fromUpdater = false, withoutTailscale = false, healthyTcp = false, withoutTerminal = false} = {}) => {
      if (withoutTailscale) rmSync(path.join(stubBin, 'tailscale'));
      if (healthyTcp) {
        const nodeHealth = path.join(stubBin, 'node-health');
        writeFileSync(nodeHealth, String.raw`#!/usr/bin/env bash
if [[ "$1" == "-e" && "$2" == 'fetch('* ]]; then
  printf '{"command":"node-health","url":"%s"}\n' "$3" >> "$STUB_LOG"
  exit 0
fi
exec node "$@"
`, {mode: 0o700});
        scenario = {...scenario, HOMEBASE_NODE: nodeHealth};
        writeFileSync(path.join(stubBin, 'seq'), '#!/usr/bin/env bash\n[[ "$*" = "1 20" ]] || exit 97\nprintf "1\\n2\\n3\\n"\n', {mode: 0o700});
      }
      let result;
      if (fromUpdater) {
        const updateLog = path.join(dir('home/.local/state/homebase'), 'update.log');
        result = await exec('bash', ['-c', 'exec >>"$1" 2>&1; shift; exec bash install.sh "$@"', 'updater', updateLog, ...args], scenario);
        result.output = readFileSync(updateLog, 'utf8');
      } else if (withoutTerminal) {
        result = await exec('setsid', ['--wait', 'bash', '-c',
          'if { true </dev/tty; } 2>/dev/null; then echo "unexpected controlling terminal" >&2; exit 97; fi; exec bash install.sh "$@"',
          'no-terminal', ...args], scenario);
      } else {
        result = await exec('bash', ['install.sh', ...args], scenario);
      }
      const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      return {...result, calls};
    };
    await run({t, install, git, exec, config, readConfig: () => JSON.parse(readFileSync(config, 'utf8')), unit, prefix, src, socket: path.join(runtime, 'homebase/serve.sock')});
  });
}

const migrationAttempts = calls => calls.filter(({command, args}) => command === 'sudo' || command === 'tailscale' && args[0] === 'serve' && args[1] === '--bg');
const configWithOrigin = config => writeFileSync(config, JSON.stringify({port: 8787, tailscale: {origin}}));
const messageBlock = (output, header) => output.match(new RegExp(`^${header}\\n([\\s\\S]*?)^--- end ---$`, 'm'))?.[1].trimEnd().split('\n');
const recoveryBlock = output => messageBlock(output, startRecovery);
const assertRecovery = result => {
  assert.equal(result.status, 1, result.output);
  assert.ok(result.output.includes(startRecovery), result.output);
  assert.ok(result.output.includes('\n--- end ---'), result.output);
  assert.match(result.output, /private socket/);
  assert.doesNotMatch(result.output, /set --operator/);
  assert.ok(!result.calls.some(({command, args}) => command === 'systemctl' && args.includes('restart')));
};

const assertMigrationAbort = (result, action) => {
  assert.equal(result.status, 1, result.output);
  const block = messageBlock(result.output, startMigrationAbort);
  assert.ok(block, result.output);
  assert.equal(block[0], action);
  assert.equal(block.at(-1), action);
  assert.doesNotMatch(result.output, /sudo password|one-time sudo step/);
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
  assert.ok(result.output.includes('Serve now targets the private socket; restart Homebase to finish: systemctl --user restart homebase'));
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

installerTest('a controlling terminal allows prompting even with piped stdin', async ({install, config, socket}) => {
  configWithOrigin(config);
  const result = await install({...denied, HOMEBASE_INSTALL_INTERACTIVE: '1', STUB_SUDO_PROMPT_EXIT: '0'});
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(migrationAttempts(result.calls).map(({command, args}) => [command, ...args]), [
    ['tailscale', 'serve', '--bg', '--https=8443', 'unix:' + socket],
    ['sudo', '-n', 'tailscale', 'serve', '--bg', '--https=8443', 'unix:' + socket],
    ['sudo', 'tailscale', 'serve', '--bg', '--https=8443', 'unix:' + socket],
  ]);
  assert.match(result.output, /Tailscale requires sudo/);
});

installerTest('POSIXLY_CORRECT without a controlling terminal still prints sudo recovery', async ({t, install, config}) => {
  if (!toolPaths.has('setsid')) return t.skip('requires setsid to guarantee no controlling terminal');
  configWithOrigin(config);
  const result = await install({...denied, POSIXLY_CORRECT: '1', HOMEBASE_INSTALL_INTERACTIVE: undefined}, undefined, {withoutTerminal: true});
  assertRecovery(result);
  assert.equal(recoveryBlock(result.output)[0], recoveryLine(getCommand));
});

installerTest('permission failure leaves the prefix, config, unit and running service untouched', async ({install, config, unit, prefix, socket}) => {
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
  const block = recoveryBlock(result.output);
  assert.equal(block[0], recoveryLine(getCommand));
  assert.equal(block.at(-1), block[0]);
  assert.ok(block.includes(`Or run once: sudo tailscale serve --bg --https=8443 unix:${socket} and then re-run the same command.`));
  assert.ok(block.every(line => line.trim()), result.output);
  assert.deepEqual(migrationAttempts(result.calls).map(({command}) => command), ['tailscale', 'sudo']);
  assert.ok(!result.calls.some(({command, args}) => command === 'tailscale' && args[0] === 'version'));
});

installerTest('the dashboard surfaces the first line of either installer abort block in job.error', async ({install, exec, git, config, src}) => {
  configWithOrigin(config);
  const updateOutput = path.join(src, 'installer-output.log');
  copyFileSync(new URL('../server/update.mjs', import.meta.url), path.join(src, 'server/update.mjs'));
  writeFileSync(path.join(src, 'server/config.mjs'), 'export const ROOT = process.cwd(), config = {updates: {check: true}};\n');
  writeFileSync(path.join(src, 'package.json'), '{"version":"1.17.0"}\n');
  mkdirSync(path.join(src, 'src'));
  await fastForward(git, src);
  for (const [scenario, action] of [
    [denied, recoveryLine(getCommand)],
    [{STUB_SERVE_STATUS_EXIT: '1'}, verifyServeLine],
    [{STUB_UNIT_ENV: 'HOMEBASE_TAILSCALE_ORIGIN=https://home.test.ts.net'}, portMismatchLine(443, 8443, 'the systemd unit drop-in')],
  ]) {
    const result = await install(scenario);
    assert.equal(result.status, 1, result.output);
    writeFileSync(updateOutput, result.output);
    const status = await exec('node', ['--input-type=module', '-e', `
      import {writeSync} from 'node:fs';
      import {applyUpdate} from './server/update.mjs';
      globalThis.fetch = async () => ({ok: true, json: async () => ({tag_name: 'v2.0.0'})});
      writeSync(1, JSON.stringify((await applyUpdate()).job));
    `], {STUB_UPDATE_OUTPUT: updateOutput});
    assert.equal(status.status, 0, status.output);
    const job = JSON.parse(status.stdout);
    assert.equal(job.state, 'failed');
    assert.equal(job.error, action);
  }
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
  const block = recoveryBlock(result.output);
  assert.equal(block[0], recoveryLine(`cd ${src} && git pull --ff-only && ./install.sh --in-place`));
  assert.equal(block.at(-1), block[0]);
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
  const result = await install(denied, ['--in-place', '--tailscale']);
  assertRecovery(result);
  assert.equal(await git('rev-parse', 'HEAD'), upgraded);
  assert.equal(recoveryBlock(result.output)[0], recoveryLine(`cd ${src} && git pull --ff-only && ./install.sh --in-place --tailscale`));
});

installerTest('an existing socket target needs no mutation, including with --tailscale', async ({install, config, prefix, socket}) => {
  configWithOrigin(config);
  const result = await install({STUB_SERVE_STATUS: serveStatus('unix:' + socket)}, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(migrationAttempts(result.calls), []);
});

installerTest('a migrated host can be upgraded again without --tailscale', async ({install, config, readConfig, socket}) => {
  const existing = {origin: 'https://home.test.ts.net:9443', login: 'owner@example.test', socket};
  writeFileSync(config, JSON.stringify({port: 8787, tailscale: existing}));
  const result = await install({STUB_SERVE_STATUS: serveStatus('unix:' + socket, 9443)});
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, existing);
  assert.deepEqual(result.calls.filter(({command}) => command === 'tailscale').map(({args}) => args), [['serve', 'status', '--json']]);
});

installerTest('--port still migrates Serve from the old TCP port', async ({install, config, readConfig, prefix, socket}) => {
  configWithOrigin(config);
  const result = await install({}, ['--prefix', prefix, '--no-start', '--port', '8888']);
  assert.equal(result.status, 0, result.output);
  assert.equal(readConfig().port, 8888);
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + socket]]);
});

installerTest('the unit Environment supplies the legacy port and overrides the configured socket', async ({install, config, readConfig, prefix}) => {
  const configuredSocket = '/configured/serve.sock', unitSocket = '/unit override/serve.sock';
  writeFileSync(config, JSON.stringify({port: 8787, tailscale: {origin, socket: configuredSocket}}));
  const result = await install({
    STUB_UNIT_ENV: `HOMEBASE_PORT=8888 "HOMEBASE_SERVE_SOCKET=${unitSocket}"`,
    STUB_SERVE_STATUS: serveStatus('http://127.0.0.1:8888'),
  }, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.equal(readConfig().tailscale.socket, configuredSocket);
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + unitSocket]]);
});

installerTest('an invalid unit socket uses the default without changing the saved socket', async ({install, config, readConfig, socket}) => {
  const configuredSocket = '/configured/serve.sock';
  writeFileSync(config, JSON.stringify({port: 8787, tailscale: {origin, socket: configuredSocket}}));
  const result = await install({STUB_UNIT_ENV: 'HOMEBASE_SERVE_SOCKET=relative/serve.sock'});
  assert.equal(result.status, 0, result.output);
  assert.equal(readConfig().tailscale.socket, configuredSocket);
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + socket]]);
});

installerTest('migrates the legacy handler on the existing non-default HTTPS port', async ({install, config, prefix, readConfig, socket}) => {
  const customOrigin = 'https://home.test.ts.net:9443';
  writeFileSync(config, JSON.stringify({port: 8787, tailscale: {origin: customOrigin}}));
  const result = await install({STUB_SERVE_STATUS: serveStatus(oldTarget, 9443)}, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.equal(readConfig().tailscale.origin, customOrigin);
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=9443', 'unix:' + socket]]);
});

installerTest('an implicit HTTPS origin port selects the legacy handler on 443', async ({install, config, socket}) => {
  writeFileSync(config, JSON.stringify({tailscale: {origin: 'https://home.test.ts.net'}}));
  const status = JSON.stringify({Web: {...JSON.parse(serveStatus(oldTarget)).Web, ...JSON.parse(serveStatus(oldTarget, 443)).Web}});
  const result = await install({STUB_SERVE_STATUS: status});
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=443', 'unix:' + socket]]);
});

installerTest('an explicitly configured HTTPS port mismatch stops before changing anything', async ({install, prefix, unit}) => {
  const result = await install({STUB_UNIT_ENV: 'HOMEBASE_TAILSCALE_ORIGIN=https://home.test.ts.net:443'});
  assertMigrationAbort(result, portMismatchLine(443, 8443, 'the systemd unit drop-in'));
  assert.deepEqual(migrationAttempts(result.calls), []);
  assert.deepEqual(readdirSync(prefix), []);
  assert.equal(existsSync(unit), false);
});

installerTest('an implicit HTTP origin port is checked against the existing HTTPS handler', async ({install, config}) => {
  writeFileSync(config, JSON.stringify({tailscale: {origin: 'http://home.test.ts.net'}}));
  const result = await install({});
  assertMigrationAbort(result, portMismatchLine(80, 8443, `the Homebase config (${config})`));
  assert.deepEqual(migrationAttempts(result.calls), []);
});

installerTest('a non-sudo dashboard abort restores the previous checkout', async ({install, config, git, src}) => {
  configWithOrigin(config);
  const {previous} = await fastForward(git, src);
  const result = await install({STUB_SERVE_STATUS_EXIT: '1'}, ['--in-place'], {fromUpdater: true});
  assertMigrationAbort(result, verifyServeLine);
  assert.equal(await git('rev-parse', 'HEAD'), previous);
});

for (const [problem, status] of [
  ['fails', {STUB_SERVE_STATUS_EXIT: '1', STUB_SERVE_STATUS_STDERR: 'status unavailable'}],
  ['returns invalid JSON', {STUB_SERVE_STATUS: '{broken'}],
]) {
  installerTest(`Serve status ${problem}: aborts before changing anything`, async ({install, config, prefix, unit}) => {
    configWithOrigin(config);
    const result = await install(status);
    assertMigrationAbort(result, verifyServeLine);
    assert.match(result.output, /cannot verify.*Serve/i);
    assert.deepEqual(migrationAttempts(result.calls), []);
    assert.deepEqual(readdirSync(prefix), []);
    assert.equal(existsSync(unit), false);
  });
}

installerTest('missing Tailscale warns and still installs for local access', async ({install, config, unit}) => {
  configWithOrigin(config);
  const result = await install({}, undefined, {withoutTailscale: true});
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /warning:.*remote access cannot work without Tailscale/i);
  assert.ok(existsSync(unit));
});

installerTest('--tailscale fails before installing when Tailscale is missing', async ({install, prefix, unit}) => {
  const result = await install({}, ['--prefix', prefix, '--no-start', '--tailscale'], {withoutTailscale: true});
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /^error: --tailscale: tailscale is not installed\.$/m);
  assert.deepEqual(readdirSync(prefix), []);
  assert.equal(existsSync(unit), false);
});

installerTest('--tailscale points Serve at the socket even without a legacy TCP target', async ({install, readConfig, prefix, socket}) => {
  const result = await install({STUB_SERVE_STATUS: '{}'}, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, {origin, login: 'cli@example.test', socket});
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + socket]]);
});

installerTest('--tailscale rewrites a nonmatching config origin after Serve is reset', async ({install, config, prefix, readConfig, socket}) => {
  writeFileSync(config, JSON.stringify({tailscale: {origin: 'https://home.test.ts.net:9443'}}));
  const result = await install({STUB_SERVE_STATUS: '{}'}, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, {origin, login: 'cli@example.test', socket});
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + socket]]);
});

installerTest('--tailscale rejects a nonmatching drop-in origin after Serve is reset', async ({install, prefix, unit}) => {
  const result = await install({STUB_SERVE_STATUS: '{}', STUB_UNIT_ENV: 'HOMEBASE_TAILSCALE_ORIGIN=https://home.test.ts.net:9443'},
    ['--prefix', prefix, '--no-start', '--tailscale']);
  assertMigrationAbort(result, portMismatchLine(9443, 8443, 'the systemd unit drop-in'));
  assert.deepEqual(migrationAttempts(result.calls), []);
  assert.equal(existsSync(unit), false);
});

installerTest('empty Serve status is treated as an empty config', async ({install, prefix, readConfig, socket}) => {
  const result = await install({STUB_SERVE_STATUS: ''}, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, {origin, login: 'cli@example.test', socket});
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + socket]]);
});

for (const [label, status, port, targets] of [
  ['other configured targets', JSON.stringify({Web: {'home.test.ts.net:9443': {Handlers: {
    '/': {Proxy: 'http://localhost:8787'}, '/other': {Proxy: 'http://127.0.0.1:9999'},
  }}}}), 9443, ['http://localhost:8787', 'http://127.0.0.1:9999']],
  ['no Web config', '{}', 8443, []],
]) {
  installerTest(`an upgrade warns and continues when Serve has ${label}`, async ({install, config, unit, socket}) => {
    writeFileSync(config, JSON.stringify({tailscale: {origin: `https://home.test.ts.net:${port}`}}));
    const result = await install({STUB_SERVE_STATUS: status});
    assert.equal(result.status, 0, result.output);
    assert.ok(existsSync(unit));
    const block = messageBlock(result.output, startServeWarning);
    assert.ok(block, result.output);
    assert.match(block.join('\n'), /2\.0 refuses remote requests over TCP/);
    if (targets.length) {
      for (const target of targets) assert.ok(block.includes(`  ${target}`), result.output);
    } else assert.ok(block.includes('Remote access is not configured in Tailscale Serve.'), result.output);
    assert.ok(block.includes(`sudo tailscale serve --bg --https=${port} unix:${socket}`), result.output);
    assert.deepEqual(migrationAttempts(result.calls), []);
  });
}

installerTest('fresh --tailscale install succeeds if setting Serve needs sudo', async ({install, readConfig, prefix, unit, socket}) => {
  const result = await install({...denied, STUB_SERVE_STATUS: '{}'}, ['--prefix', prefix, '--no-start', '--tailscale']);
  assert.equal(result.status, 0, result.output);
  assert.ok(existsSync(unit));
  assert.deepEqual(readConfig().tailscale, {origin, login: 'cli@example.test', socket});
  const block = recoveryBlock(result.output);
  assert.equal(block[0], `sudo tailscale serve --bg --https=8443 unix:${socket}`);
  assert.equal(block.at(-1), block[0]);
});

installerTest('tarball migration recovery includes --tailscale when explicitly requested', async ({install, config, prefix}) => {
  configWithOrigin(config);
  const result = await install(denied, ['--prefix', prefix, '--no-start', '--tailscale']);
  assertRecovery(result);
  assert.equal(recoveryBlock(result.output)[0], recoveryLine(getCommand + ' -s -- --tailscale'));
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
  const result = await install({STUB_RESTART_STDERR: 'restart failed', STUB_SERVE_STATUS: serveStatus(oldTarget, 9443),
    STUB_UNIT_ENV: 'HOMEBASE_TAILSCALE_ORIGIN=https://home.test.ts.net:9443'}, ['--prefix', prefix]);
  assert.equal(result.status, 1, result.output);
  assert.ok(result.output.includes('If you roll back to Homebase 1.17, restore the previous Serve target with: tailscale serve --bg --https=9443 ' + oldTarget), result.output);
  const [serve] = migrationAttempts(result.calls);
  const restart = result.calls.find(({command, args}) => command === 'systemctl' && args.includes('restart'));
  assert.equal(serve.copied, false);
  assert.equal(restart.copied, true);
  assert.ok(result.calls.indexOf(serve) < result.calls.indexOf(restart));
});

installerTest('the unit port override is reported and TCP probes use the effective port', async ({install, config, prefix, socket}) => {
  writeFileSync(config, JSON.stringify({tailscale: {origin, login: 'owner@example.test'}}));
  const result = await install({
    STUB_RESTART_EXIT: '0', STUB_UNIT_ENV: 'HOMEBASE_PORT=8888',
    STUB_SERVE_STATUS: serveStatus('http://127.0.0.1:8888'),
  }, ['--prefix', prefix, '--port', '9999'], {healthyTcp: true});
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + socket]]);
  const probes = result.calls.filter(({command}) => command === 'node-health');
  assert.equal(probes.length, 3);
  assert.ok(probes.every(({url}) => url === 'http://127.0.0.1:8888/'));
  assert.match(result.output, /^note: HOMEBASE_PORT=8888 in the systemd unit overrides --port 9999; edit the drop-in to change the port\.$/m);
});

for (const [label, tailscale, roles, unitEnv, waits] of [
  ['no login or roles', {origin}, undefined, '', false],
  ['an invalid role', {origin}, {'user@example.test': 'invalid'}, '', false],
  ['no origin', {login: 'owner@example.test'}, {'user@example.test': 'viewer'}, '', false],
  ['a config login', {origin, login: 'owner@example.test'}, undefined, '', true],
  ['a unit login', {origin}, undefined, 'HOMEBASE_TAILSCALE_LOGIN=owner@example.test', true],
  ['a config role', {origin}, {'user@example.test': 'viewer'}, '', true],
]) {
  installerTest(`socket wait follows server configuration with ${label}`, async ({install, config, prefix, socket}) => {
    writeFileSync(config, JSON.stringify({tailscale, access: {roles}}));
    const result = await install({STUB_RESTART_EXIT: '0', STUB_UNIT_ENV: unitEnv}, ['--prefix', prefix], {healthyTcp: true});
    assert.equal(result.status, 0, result.output);
    assert.equal(result.calls.filter(({command}) => command === 'node-health').length, waits ? 3 : 1);
    assert.equal(result.output.includes(`warning: Homebase started, but the private Serve socket ${socket} did not appear.`), waits, result.output);
  });
}

installerTest('--fleet enables Tailscale Serve and merges exact and short-name origins into access.allowedOrigins', async ({install, config, prefix, readConfig, socket}) => {
  writeFileSync(config, JSON.stringify({access: {allowedOrigins: ['https://existing.test.ts.net:8443']}}));
  const result = await install(
    {STUB_SERVE_STATUS: '{}'},
    ['--prefix', prefix, '--no-start', '--fleet', 'hub', '--fleet', 'https://other.test.ts.net:9443'],
  );
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, {origin, login: 'cli@example.test', socket});
  assert.deepEqual(readConfig().access.allowedOrigins, [
    'https://existing.test.ts.net:8443',
    'https://hub.test.ts.net:8443',
    'https://other.test.ts.net:9443',
  ]);
  assert.deepEqual(migrationAttempts(result.calls).map(({args}) => args), [['serve', '--bg', '--https=8443', 'unix:' + socket]]);
  assert.match(result.output, /Fleet access allowed for: https:\/\/hub\.test\.ts\.net:8443/);
});

installerTest('--fleet rejects invalid origins before touching Serve or installing files', async ({install, prefix, unit}) => {
  const result = await install(
    {STUB_SERVE_STATUS: '{}'},
    ['--prefix', prefix, '--no-start', '--fleet', 'http://insecure.ts.net'],
  );
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /error: --fleet: invalid origin/);
  assert.deepEqual(migrationAttempts(result.calls), []);
  assert.deepEqual(readdirSync(prefix), []);
  assert.equal(existsSync(unit), false);
});

installerTest('--local-only refuses combination with --fleet or --tailscale', async ({exec, prefix}) => {
  const result = await exec('bash', ['install.sh', '--prefix', prefix, '--no-start', '--local-only', '--fleet', 'hub']);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /--local-only cannot be combined/);
});

installerTest('interactive fresh install guides Tailscale and Fleet access in one terminal run', async ({exec, prefix, readConfig, socket}) => {
  const result = await exec('bash', ['-c', 'printf "y\\nhub\\n" | bash install.sh --prefix "$1" --no-start', 'sh', prefix], {
    HOMEBASE_INSTALL_INTERACTIVE: '1',
    STUB_SERVE_STATUS: '{}',
  });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readConfig().tailscale, {origin, login: 'cli@example.test', socket});
  assert.deepEqual(readConfig().access.allowedOrigins, ['https://hub.test.ts.net:8443']);
});
