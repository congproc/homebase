import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, readdir, symlink, access, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {retireUnit, restoreUnit, purgeRetired, listRetired, RETIRED_ID} from '../server/unit-retire.mjs';

const exists = p => access(p).then(() => true, () => false);
const NOW = new Date('2026-12-21T23:30:05Z');

async function setup() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'hb-retire-'));
  const unitDir = path.join(base, 'units'), retiredRoot = path.join(base, 'retired');
  await mkdir(unitDir);
  await writeFile(path.join(unitDir, 'a.service'), '[Service]\nExecStart=/bin/true\n');
  const calls = [];
  const systemctl = async args => { calls.push(args); return {ok: true}; };
  return {base, unitDir, retiredRoot, calls, systemctl, cleanup: () => rm(base, {recursive: true, force: true})};
}

test('retires service only', async () => {
  const t = await setup();
  try {
    const {id} = await retireUnit({...t, unit: 'a.service', timer: null, wasEnabled: true, now: NOW});
    assert.match(id, RETIRED_ID);
    assert.equal(await exists(path.join(t.unitDir, 'a.service')), false);
    assert.equal(await exists(path.join(t.retiredRoot, id, 'a.service')), true);
    const m = JSON.parse(await readFile(path.join(t.retiredRoot, id, 'manifest.json'), 'utf8'));
    assert.deepEqual({...m, retiredAt: undefined}, {scope: 'user', unit: 'a.service', timer: null, dropIn: false, wasEnabled: true, retiredAt: undefined});
    assert.deepEqual(t.calls, [['disable', '--now', 'a.service'], ['daemon-reload'], ['reset-failed', 'a.service']]);
  } finally { await t.cleanup(); }
});

test('retires timer with service', async () => {
  const t = await setup();
  try {
    await writeFile(path.join(t.unitDir, 'a.timer'), '[Timer]\nOnCalendar=daily\n');
    const {id} = await retireUnit({...t, unit: 'a.service', timer: 'a.timer', wasEnabled: true, now: NOW});
    assert.equal(await exists(path.join(t.unitDir, 'a.timer')), false);
    assert.equal(await exists(path.join(t.retiredRoot, id, 'a.timer')), true);
    assert.deepEqual(t.calls.slice(0, 2), [['disable', '--now', 'a.timer'], ['disable', '--now', 'a.service']]);
  } finally { await t.cleanup(); }
});

test('moves and restores drop-in dir', async () => {
  const t = await setup();
  try {
    await mkdir(path.join(t.unitDir, 'a.service.d'));
    await writeFile(path.join(t.unitDir, 'a.service.d', 'x.conf'), 'X');
    await writeFile(path.join(t.unitDir, 'a.service.d', 'x.conf.bak'), 'OLD');
    const {id} = await retireUnit({...t, unit: 'a.service', timer: null, wasEnabled: false, now: NOW});
    assert.equal(await exists(path.join(t.unitDir, 'a.service.d')), false);
    t.calls.length = 0;
    assert.deepEqual(await restoreUnit({...t, id}), {unit: 'a.service'});
    assert.equal(await readFile(path.join(t.unitDir, 'a.service.d', 'x.conf'), 'utf8'), 'X');
    assert.equal(await readFile(path.join(t.unitDir, 'a.service.d', 'x.conf.bak'), 'utf8'), 'OLD');
    assert.equal(await exists(path.join(t.retiredRoot, id)), false);
    assert.deepEqual(t.calls, [['daemon-reload']]);
  } finally { await t.cleanup(); }
});

test('restore refuses collision', async () => {
  const t = await setup();
  try {
    const {id} = await retireUnit({...t, unit: 'a.service', timer: null, wasEnabled: false, now: NOW});
    await writeFile(path.join(t.unitDir, 'a.service'), 'new');
    await assert.rejects(restoreUnit({...t, id}), /already exists/);
    assert.equal(await exists(path.join(t.retiredRoot, id, 'a.service')), true);
    assert.equal(await readFile(path.join(t.unitDir, 'a.service'), 'utf8'), 'new');
  } finally { await t.cleanup(); }
});

test('rejects bad retired ids', async () => {
  const t = await setup();
  try {
    await mkdir(t.retiredRoot, {recursive: true});
    const outside = path.join(t.base, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(t.retiredRoot, 'b.service-20261221T000000'));
    for (const id of ['../x', 'a.service', 'a.service-2026', '-a.service-20261221T000000', 'b.service-20261221T000000']) {
      await assert.rejects(restoreUnit({...t, id}), undefined, id);
      await assert.rejects(purgeRetired({retiredRoot: t.retiredRoot, id}), undefined, id);
    }
    assert.equal(await exists(outside), true);
  } finally { await t.cleanup(); }
});

test('refuses symlink unit and missing unit', async () => {
  const t = await setup();
  try {
    await symlink(path.join(t.unitDir, 'a.service'), path.join(t.unitDir, 'l.service'));
    await assert.rejects(retireUnit({...t, unit: 'l.service', timer: null, wasEnabled: false}), /regular/);
    await assert.rejects(retireUnit({...t, unit: 'nope.service', timer: null, wasEnabled: false}), /regular/);
    await assert.rejects(retireUnit({...t, unit: '../a.service', timer: null, wasEnabled: false}), /Invalid/);
    assert.deepEqual(t.calls, []);
  } finally { await t.cleanup(); }
});

test('failed disable aborts before moving', async () => {
  const t = await setup();
  try {
    const systemctl = async () => ({ok: false, error: 'boom'});
    await assert.rejects(retireUnit({...t, systemctl, unit: 'a.service', timer: null, wasEnabled: false}), /boom/);
    assert.equal(await exists(path.join(t.unitDir, 'a.service')), true);
    assert.equal(await exists(t.retiredRoot) && (await readdir(t.retiredRoot)).length > 0, false);
  } finally { await t.cleanup(); }
});

test('purge removes folder and list skips folders without manifest', async () => {
  const t = await setup();
  try {
    await writeFile(path.join(t.unitDir, 'b.service'), 'b');
    const a = await retireUnit({...t, unit: 'a.service', timer: null, wasEnabled: true, now: NOW});
    const b = await retireUnit({...t, unit: 'b.service', timer: null, wasEnabled: false, now: new Date('2026-12-22T01:00:00Z')});
    await mkdir(path.join(t.retiredRoot, 'c.service-20261220T000000'));
    const list = await listRetired({retiredRoot: t.retiredRoot, scope: 'user'});
    assert.deepEqual(list.map(r => r.id), [b.id, a.id]);
    assert.equal(list[1].wasEnabled, true);
    await purgeRetired({retiredRoot: t.retiredRoot, id: a.id});
    assert.equal(await exists(path.join(t.retiredRoot, a.id)), false);
    assert.deepEqual(await listRetired({retiredRoot: path.join(t.base, 'none'), scope: 'user'}), []);
  } finally { await t.cleanup(); }
});
