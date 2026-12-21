import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {parseExecPath, manageRefusal, helperSupportsManage, missingPaths} from '../server/service-manage.mjs';

const svc = (over = {}) => ({id: 'user:a.service', unit: 'a.service', scope: 'user', ...over});

test('parseExecPath reads the first path= value', () => {
  assert.equal(parseExecPath('{ path=/a/b ; argv[]=/a/b x ; ignore_errors=no ; start_time=[n/a] }'), '/a/b');
  assert.equal(parseExecPath(''), null);
  assert.equal(parseExecPath(undefined), null);
});

test('manageRefusal allows a plain user unit', () => {
  assert.equal(manageRefusal(svc(), {serviceManage: false, hiddenUnits: []}), null);
});

test('manageRefusal refuses homebase, snap, night-sleep, hidden and manual units', () => {
  const opts = {serviceManage: true, hiddenUnits: ['secret-']};
  for (const s of [svc({unit: 'homebase.service'}), svc({unit: 'snap.x.service'}), svc({unit: 'server-night-sleep.service', scope: 'system'}), svc({unit: 'secret-thing.service'}), svc({manual: true}), svc({unit: '-x.service'})])
    assert.ok(manageRefusal(s, opts), s.unit);
});

test('manageRefusal refuses system units until the helper supports management', () => {
  const sys = svc({id: 'system:ollama.service', unit: 'ollama.service', scope: 'system'});
  assert.match(manageRefusal(sys, {serviceManage: false, hiddenUnits: [], setupCommand: 'sudo x'}), /admin setup/);
  assert.equal(manageRefusal(sys, {serviceManage: true, hiddenUnits: []}), null);
});

test('serviceManage false without marker, true with it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hb-helper-'));
  try {
    const p = path.join(dir, 'homebase-power');
    await writeFile(p, "SERVICE_ACTIONS = ('start',)\n");
    assert.equal(await helperSupportsManage(p), false);
    await writeFile(p, "X = 1\nSERVICE_MANAGEMENT = 1\n");
    assert.equal(await helperSupportsManage(p), true);
    assert.equal(await helperSupportsManage(path.join(dir, 'missing')), false);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test('missingPaths reports only paths that do not exist', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hb-miss-'));
  try {
    assert.deepEqual(await missingPaths({ExecStart: `{ path=${dir}/nope ; argv[]=x }`, WorkingDirectory: `${dir}/gone`}), {exec: `${dir}/nope`, dir: `${dir}/gone`});
    assert.equal(await missingPaths({ExecStart: '{ path=/bin/sh ; argv[]=sh }', WorkingDirectory: dir}), undefined);
    assert.equal(await missingPaths({ExecStart: '', WorkingDirectory: `!${dir}/optional`}), undefined);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
