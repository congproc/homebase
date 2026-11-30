import test from 'node:test';
import assert from 'node:assert/strict';
import {closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createCleanup, createTools} from '../server/cleanup.mjs';
import {createDiskReader} from '../server/disks.mjs';
import {getPowerState} from '../server/services.mjs';
import {createSpace} from '../server/space.mjs';
import {forgetSudoCache, sudoAllows} from '../server/sudo.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hb-perf-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return root;
}

function setEnv(t, key, value) {
  const old = process.env[key];
  process.env[key] = value;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}

test('service inventory splits large requests and retries missing or truncated units', async t => {
  const root = fixture(t), dir = join(root, '.config/systemd/user');
  mkdirSync(dir, {recursive: true});
  setEnv(t, 'HOME', root);
  setEnv(t, 'PATH', `${root}:${process.env.PATH}`);
  const units = Array.from({length: 64}, (_, i) => `perf-test-${String(i).padStart(2, '0')}.service`);
  for (const unit of units) writeFileSync(join(dir, unit), '');
  for (const command of ['journalctl', 'sudo']) writeFileSync(join(root, command), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  writeFileSync(join(root, 'systemctl'), String.raw`#!${process.execPath}
const {appendFileSync, writeFileSync} = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--user' && args[1] === 'show') {
  const units = args.slice(2).filter(a => a.endsWith('.service'));
  appendFileSync(__filename + '.log', units.join(' ') + '\n');
  writeFileSync(1, units.filter(u => units.length === 1 || u !== 'perf-test-02.service')
    .map(u => 'Id=' + u + '\nDescription=' + 'a'.repeat(40000) + '\nActiveState=active\nMainPID=123')
    .join('\n\n'));
}
`, {mode: 0o755});
  const {services} = await getPowerState(true);
  const found = services.filter(s => s.scope === 'user' && units.includes(s.unit));
  assert.equal(found.length, units.length);
  const calls = readFileSync(join(root, 'systemctl.log'), 'utf8').trim().split('\n').map(line => line.split(' '));
  for (const service of found) assert.deepEqual([service.state, service.pid, service.error], ['active', 123, undefined], service.unit);
  assert.ok(calls.every(call => call.length <= 32));
  assert.ok(calls.some(call => call.length === 1 && call[0] === 'perf-test-02.service'));
  assert.ok(calls.some(call => call.length === 1 && call[0] === 'perf-test-31.service'));
});

test('disk topology refreshes on mountinfo changes and drops usage for a missing mount', async t => {
  const root = fixture(t), mount = join(root, 'mounted volume'), mountInfo = join(root, 'self/mountinfo');
  setEnv(t, 'PATH', `${root}:${process.env.PATH}`);
  mkdirSync(mount);
  mkdirSync(join(root, 'self'));
  const parent = '1 0 0:1 / / rw - tmpfs tmpfs rw\n';
  writeFileSync(mountInfo, parent + `2 1 8:1 / ${mount.replace(' ', '\\040')} rw - ext4 /dev/sda1 rw\n`);
  writeFileSync(join(root, 'lsblk'), '#!/bin/sh\nprintf x >> "$0.log"\ncat "$0.json"\n', {mode: 0o755});
  writeFileSync(join(root, 'lsblk.json'), JSON.stringify({blockdevices: [{
    name: 'sda', type: 'disk', size: 1000, children: [{name: 'sda1', type: 'part', size: 1000, mountpoints: [mount], fssize: 1000, fsused: 500}],
  }]}));
  const read = createDiskReader({sys: root, proc: root, smartRead: async () => null});
  assert.deepEqual((await read(1000)).items[0].volumes[0].mounts, [mount]);
  assert.ok((await read(2000)).items[0].volumes[0].total > 1000);
  assert.equal(readFileSync(join(root, 'lsblk.log'), 'utf8'), 'x');
  writeFileSync(mountInfo, parent);
  const {items: [disk]} = await read(3000);
  assert.equal(readFileSync(join(root, 'lsblk.log'), 'utf8'), 'xx');
  assert.deepEqual(disk.volumes[0].mounts, []);
  assert.equal(disk.volumes[0].total, undefined);
  assert.equal(disk.usage, null);
  assert.equal((await read(4000)).items[0].usage, null);
});

test('sudoAllows caps the lifetime of a missing rule and preserves the positive TTL', async t => {
  const root = fixture(t), rules = join(root, 'sudo.rules');
  setEnv(t, 'PATH', `${root}:${process.env.PATH}`);
  writeFileSync(join(root, 'sudo'), '#!/bin/sh\ncat "$0.rules"\n', {mode: 0o755});
  writeFileSync(rules, '/usr/local/sbin/homebase-power cleanup\n');
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  forgetSudoCache();
  t.after(forgetSudoCache);
  assert.equal(await sudoAllows('homebase-power smart', 600000), false);
  writeFileSync(rules, '/usr/local/sbin/homebase-power smart\n');
  now += 59000;
  assert.equal(await sudoAllows('homebase-power smart', 600000), false);
  now += 1000;
  assert.equal(await sudoAllows('homebase-power cleanup', 600000), true);
  assert.equal(await sudoAllows('homebase-power smart', 600000), true);
});

test('cleanup refresh starts a new measurement after a mutation and keeps its cache', {timeout: 5000}, async () => {
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  const results = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const tool = {id: 'test', label: 'Test', run: async () => 'done', measure: async () => {
    const call = calls++;
    started[call]?.resolve();
    return results[call]?.promise;
  }};
  const cleanup = createCleanup({tools: [tool], rootAllowed: async () => false});
  const stale = cleanup.measureAll();
  await started[0].promise;
  await cleanup.run(tool.id);
  const fresh = cleanup.measureAll(true);
  await started[1].promise;
  results[0].resolve({bytes: 99});
  assert.equal((await stale)[0].bytes, 99);
  const next = cleanup.measureAll();
  results[1].resolve({bytes: 2});
  for (const measurement of [fresh, next, cleanup.measureAll()]) assert.equal((await measurement)[0].bytes, 2);
  assert.equal(calls, 2);
});

test('both Docker prunes invalidate the shared df cache', async t => {
  const root = fixture(t);
  setEnv(t, 'PATH', `${root}:${process.env.PATH}`);
  t.mock.method(Date, 'now', () => 100000);
  writeFileSync(join(root, 'docker'), String.raw`#!/bin/sh
case "$2" in
  df) printf '{"Type":"Images","Reclaimable":"%sB","TotalCount":1}\n' "$(cat "$0.bytes")" ;;
  prune) printf 0 > "$0.bytes" ;;
esac
`, {mode: 0o755});
  const tools = createTools();
  const image = tools.find(tool => tool.id === 'docker-images');
  const build = tools.find(tool => tool.id === 'docker-build');
  writeFileSync(join(root, 'docker.bytes'), '10');
  assert.equal((await image.measure()).bytes, 10);
  await build.run();
  assert.equal((await image.measure()).bytes, 0);
  writeFileSync(join(root, 'docker.bytes'), '20');
  assert.equal((await image.measure()).bytes, 0);
  await image.run();
  writeFileSync(join(root, 'docker.bytes'), '30');
  assert.equal((await image.measure()).bytes, 30);
});

test('forced cleanup route refresh bypasses the deleted-open cache', async t => {
  const root = fixture(t), file = join(root, 'held.log');
  t.mock.method(Date, 'now', () => 100000);
  const cleanup = createCleanup({tools: [], rootAllowed: async () => false});
  const space = createSpace();
  const findHeld = ({items}) => items.some(i => i.pid === process.pid && i.path === file);
  writeFileSync(file, Buffer.alloc(65536, 1));
  const fd = openSync(file, 'r');
  try {
    unlinkSync(file);
    assert.ok(findHeld(await space.deletedOpen(root)));
  } finally { closeSync(fd); }
  assert.ok(findHeld(await space.deletedOpen(root)));
  const [, deleted] = await Promise.all([cleanup.measureAll(true), space.deletedOpen(root)]);
  assert.equal(findHeld(deleted), false);
});
