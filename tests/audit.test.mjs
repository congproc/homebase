import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {createAudit} from '../server/audit.mjs';

const at = 1764665000123;
const hostId = '550e8400-e29b-41d4-a716-446655440000';
const entry = {actor: 'ops@example.com', role: 'operator', transport: 'serve', method: 'POST', path: '/api/v1/storage', outcome: 'ok'};
const unknownDenial = {...entry, actor: 'unknown', role: null, outcome: 'denied'};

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

test('an unknown-denial flood with attempted logins is capped and summarized before the next authenticated record', async t => {
  const file = await fixture(t);
  const audit = createAudit({file, hostId, now: () => at});
  const attemptedLogin = `${'x'.repeat(250)}@example.com`;
  const denial = {...unknownDenial, attemptedLogin};
  for (let i = 0; i < 20; i++) {
    audit.record(denial);
    audit.record({...entry, payload: {id: `post-${i}`}});
  }
  for (let i = 20; i < 100; i++) audit.record(denial);
  await audit.record({...entry, outcome: 'denied', payload: {id: 'authz-denial'}});
  await audit.record({...unknownDenial, role: 'viewer', payload: {id: 'viewer-denial'}});

  const records = await lines(file);
  const unknown = records.filter(row => row.actor === 'unknown' && row.role === null);
  assert.equal(unknown.length, 21);
  assert.ok(unknown.slice(0, 20).every(row => row.attemptedLogin === attemptedLogin.slice(0, 254)));
  assert.ok(unknown.slice(0, 20).every(row => row.path === unknownDenial.path && row.suppressed === undefined));
  const summary = unknown.at(-1);
  assert.equal(summary.at, at);
  assert.equal(summary.hostId, hostId);
  assert.equal(summary.outcome, 'denied');
  assert.equal(summary.path, null);
  assert.equal(summary.suppressed, 80);
  assert.equal(summary.attemptedLogin, undefined);
  assert.equal(records.at(-3), summary);
  assert.equal(records.at(-1).target, 'viewer-denial');
  assert.deepEqual(records.filter(row => row.actor === entry.actor).map(row => [row.target, row.outcome]), [
    ...Array.from({length: 20}, (_, i) => [`post-${i}`, 'ok']), ['authz-denial', 'denied'],
  ]);
});

test('unknown-denial tokens refill at 20 per minute and flush the suppression count once', async t => {
  const file = await fixture(t);
  let time = at;
  const audit = createAudit({file, now: () => time});
  for (let i = 0; i < 20; i++) audit.record(unknownDenial);
  audit.record(unknownDenial);
  time += 2_999;
  audit.record(unknownDenial);
  time++;
  await audit.record(unknownDenial);
  await audit.record(entry);

  const records = await lines(file);
  assert.equal(records.length, 23);
  assert.equal(records[20].suppressed, 2);
  assert.equal(records[20].at, time);
  assert.equal(records[21].path, entry.path);
  assert.equal(records[21].actor, 'unknown');
  assert.equal(records[22].suppressed, undefined);
});

test('a full pending queue suppresses unknown denials and preserves authenticated writes', async t => {
  const file = await fixture(t);
  const audit = createAudit({file, now: () => at});
  for (let i = 0; i < 1_001; i++) audit.record(entry);
  for (let i = 0; i < 10; i++) audit.record(unknownDenial);
  await audit.record(entry);
  await audit.record(unknownDenial);

  const records = await lines(file);
  assert.equal(records.length, 1_004);
  assert.equal(records.filter(row => row.actor === entry.actor).length, 1_002);
  assert.equal(records[1_001].suppressed, 10);
  assert.equal(records.at(-1).actor, 'unknown');
  assert.equal(records.at(-1).path, unknownDenial.path);
});

test('audit truncates the pathname to 256 characters', async t => {
  const file = await fixture(t);
  const audit = createAudit({file});
  const path = `/api/v1/${'x'.repeat(4_096)}`;
  await audit.record({...unknownDenial, path});
  const [record] = await lines(file);
  assert.equal(record.path.length, 256);
  assert.equal(record.path, path.slice(0, 256));
});

test('queued records capture their timestamps when called', async t => {
  const file = await fixture(t);
  let time = at;
  const audit = createAudit({file, now: () => time});
  audit.record(entry);
  time++;
  const pending = audit.record(entry);
  time++;
  await pending;
  assert.deepEqual((await lines(file)).map(row => row.at), [at, at + 1]);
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
