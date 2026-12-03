import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createFleetOrigins, mutateAllowedOriginsFile} from '../server/fleet-origins.mjs';

const originA = 'https://cong-home.tail7113f8.ts.net:8443';
const originB = 'https://macbook.tail7113f8.ts.net:8443';

test('mutateAllowedOriginsFile persists allowlisted origins atomically with 0600 mode and preserves other config', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-origins-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    port: 8787,
    access: {roles: {'viewer@example.com': 'viewer'}},
    energy: {tapo: {host: '192.168.1.50', email: 'a@b', password: 'secret'}},
  }), {mode: 0o600});

  const added = await mutateAllowedOriginsFile(configPath, 'add', originA);
  assert.equal(added.changed, true);
  assert.deepEqual(added.origins, [originA]);

  const saved = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(saved.access.allowedOrigins, [originA]);
  assert.deepEqual(saved.access.roles, {'viewer@example.com': 'viewer'});
  assert.equal(saved.energy.tapo.password, 'secret');
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);

  const duplicate = await mutateAllowedOriginsFile(configPath, 'add', originA);
  assert.equal(duplicate.changed, false);
  assert.deepEqual(duplicate.origins, [originA]);

  const removed = await mutateAllowedOriginsFile(configPath, 'remove', originA);
  assert.equal(removed.changed, true);
  assert.deepEqual(removed.origins, []);
});

test('mutateAllowedOriginsFile rejects invalid origins and caps at 32 entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-origins-bad-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const configPath = join(dir, 'config.json');

  for (const bad of ['http://a.ts.net', 'https://a.ts.net/', 'https://*.ts.net', 'https://a.ts.net/path', '']) {
    await assert.rejects(() => mutateAllowedOriginsFile(configPath, 'add', bad), /exact https:\/\//);
  }

  const full = Array.from({length: 32}, (_, i) => `https://h${i}.tail7113f8.ts.net:8443`);
  await writeFile(configPath, JSON.stringify({access: {allowedOrigins: full}}));
  await assert.rejects(() => mutateAllowedOriginsFile(configPath, 'add', originA), /At most 32/);
});

test('createFleetOrigins updates live in-memory list and serializes concurrent writes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-origins-live-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const configPath = join(dir, 'config.json');

  const manager = createFleetOrigins({configPath, initialOrigins: []});
  assert.deepEqual(manager.list(), []);

  await Promise.all([manager.add(originA), manager.add(originB)]);
  assert.deepEqual(manager.list(), [originA, originB]);

  await manager.remove(originA);
  assert.deepEqual(manager.list(), [originB]);

  const onDisk = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(onDisk.access.allowedOrigins, [originB]);
});
