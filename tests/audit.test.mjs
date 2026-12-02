import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {createAudit} from '../server/audit.mjs';

const at = 1764665000123;
const hostId = '550e8400-e29b-41d4-a716-446655440000';
const entry = {actor: 'ops@example.com', role: 'operator', transport: 'serve', method: 'POST', path: '/api/v1/storage', outcome: 'ok'};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hb-audit-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return join(dir, 'state', 'audit.jsonl');
}

async function lines(file) {
  return (await readFile(file, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
}

test('audit captures only allowlisted payload strings with deterministic target priority and private modes', async t => {
  const file = await fixture(t);
  const audit = createAudit({file, hostId, now: () => at});
  await audit.record({...entry, payload: {
    action: 'a'.repeat(121), id: 'i'.repeat(121), mount: '/mount', tool: 'tool', kind: 'docker', mode: 'm'.repeat(121),
    password: 'a-private-password', path: '/private/path', paths: ['/another/private/path'], other: 'unlisted',
  }});
  await audit.record({...entry, outcome: 'error', error: 'e'.repeat(121), payload: {mount: '/mount', tool: 'tool'}});
  await audit.record({...entry, payload: {action: {password: 'nested-secret'}, id: ['nested-path'], tool: 'tool', kind: 'docker', mode: {path: '/private/mode'}}});
  await audit.record({...entry, payload: {kind: 'docker'}});
  await audit.record({...entry, actor: 'unknown', role: null, method: 'GET', outcome: 'denied', error: 'Origin denied'});
  assert.deepEqual(await lines(file), [
    {at, hostId, ...entry, action: 'a'.repeat(120), target: 'i'.repeat(120), mode: 'm'.repeat(120)},
    {at, hostId, ...entry, action: null, target: '/mount', outcome: 'error', error: 'e'.repeat(120)},
    {at, hostId, ...entry, action: null, target: 'tool'},
    {at, hostId, ...entry, action: null, target: 'docker'},
    {at, hostId, ...entry, actor: 'unknown', role: null, method: 'GET', action: null, target: null, outcome: 'denied', error: 'Origin denied'},
  ]);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(file))).mode & 0o777, 0o700);
});

test('errors cannot copy a password or raw paths from the payload into the audit log', async t => {
  const file = await fixture(t);
  const audit = createAudit({file});
  await audit.record({...entry, outcome: 'error', payload: {password: 'secret123', path: 'file name', paths: ['other name']},
    error: 'Command failed for secret123: file name, other name'});
  const [record] = await lines(file);
  assert.equal(record.hostId, null);
  assert.equal(typeof record.error, 'string');
  assert.doesNotMatch(record.error, /secret123|file name|other name/);
});

test('rotation checks the next line size and keeps only the most recent archive', async t => {
  const file = await fixture(t);
  const sample = createAudit({file, now: () => at});
  await sample.record({...entry, payload: {id: 'one'}});
  const audit = createAudit({file, now: () => at, maxBytes: (await stat(file)).size * 2});
  const targets = async filename => (await lines(filename)).map(row => row.target);
  await audit.record({...entry, payload: {id: 'two'}});
  assert.deepEqual(await targets(file), ['one', 'two']);
  assert.deepEqual(await readdir(dirname(file)), ['audit.jsonl']);
  await audit.record({...entry, payload: {id: 'six'}});
  assert.deepEqual(await targets(file + '.1'), ['one', 'two']);
  await audit.record({...entry, payload: {id: 'ten'}});
  await audit.record({...entry, payload: {id: 'end'}});
  assert.deepEqual(await targets(file + '.1'), ['six', 'ten']);
  assert.deepEqual(await targets(file), ['end']);
  assert.deepEqual((await readdir(dirname(file))).sort(), ['audit.jsonl', 'audit.jsonl.1']);
  assert.equal((await stat(file + '.1')).mode & 0o777, 0o600);
});

test('concurrent records land intact and in queue order', async t => {
  const file = await fixture(t);
  const audit = createAudit({file});
  const ids = Array.from({length: 60}, (_, i) => `id-${i}`);
  await Promise.all(ids.map(id => audit.record({...entry, payload: {id}})));
  assert.deepEqual((await lines(file)).map(row => row.target), ids);
});

test('write failures log once, resolve without throwing, and permit later records', async t => {
  const file = await fixture(t);
  const dir = dirname(file);
  await writeFile(dir, 'block directory creation');
  const log = t.mock.method(console, 'warn', () => {});
  const audit = createAudit({file});
  await Promise.all([audit.record(entry), audit.record(entry)]);
  assert.equal(log.mock.callCount(), 1);
  await rm(dir);
  await mkdir(dir, {mode: 0o700});
  await audit.record(entry);
  assert.equal((await lines(file)).length, 1);
});
