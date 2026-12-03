import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {createAudit} from '../server/audit.mjs';
import {createFleetOrigins} from '../server/fleet-origins.mjs';
import {createSettings} from '../server/settings.mjs';

const password = 'fake-plug-password';
const plug = {host: '192.0.2.54', email: 'plug@example.test'};
const allAutomatic = {docker: null, tmux: null, ai: null, traffic: null, energy: null, gpu: null};

async function fixture(t, initial, options) {
  const dir = await mkdtemp(join(tmpdir(), 'homebase-settings-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const configPath = join(dir, initial === undefined ? 'private/config.json' : 'config.json');
  if (initial !== undefined) await writeFile(configPath, JSON.stringify(initial), {mode: 0o644});
  return {
    dir, configPath,
    settings: createSettings({configPath, hostname: 'homeserver', env: {}, ...options}),
    read: async () => JSON.parse(await readFile(configPath, 'utf8')),
  };
}

test('GET returns defaults and only shows password presence for a configured plug', async t => {
  const empty = await fixture(t);
  const defaults = {
    general: {displayName: null, hostname: 'homeserver'},
    energy: {plug: null, tariff: {preset: 'none', pricePerKwh: null, currency: '', vat: null}, householdKwh: 0},
    features: allAutomatic,
    discovery: {enabled: true},
    restart: {supported: false},
  };
  assert.deepEqual(await empty.settings.get(), defaults);

  const {settings} = await fixture(t, {
    displayName: 'Kitchen',
    energy: {tapo: {...plug, password}, pricePerKwh: 3000, currency: 'VND', vat: 0.08, householdKwh: 250},
    features: {gpu: false, unknown: true},
    discovery: {enabled: false},
  });
  const data = await settings.get();
  assert.deepEqual(data, {
    ...defaults,
    general: {displayName: 'Kitchen', hostname: 'homeserver'},
    energy: {plug: {...plug, hasPassword: true}, tariff: {preset: 'flat', pricePerKwh: 3000, currency: 'VND', vat: 0.08}, householdKwh: 250},
    features: {...allAutomatic, gpu: false},
    discovery: {enabled: false},
  });
  assert.ok(!JSON.stringify(data).includes(password));
});

test('each save preserves unmanaged keys, records only its section, and writes with mode 0600', async t => {
  const initial = {
    port: 9876,
    energy: {units: 'kWh', tapo: {label: 'existing'}},
    discovery: {scope: 'lan'},
    features: {futureFeature: true, docker: true},
  };
  const {dir, configPath, read} = await fixture(t, initial);
  const file = join(dir, 'audit.jsonl');
  const audit = createAudit({file, now: () => 123});
  let pending;
  const settings = createSettings({configPath, env: {}, exit: () => assert.fail('Unexpected exit'),
    audit: {record: event => { pending = audit.record(event); }}});
  const owner = {login: 'owner@example.test', role: 'owner', transport: 'serve'};
  const save = (section, fields) => settings.post({action: 'save', section, ...fields}, owner);
  assert.deepEqual(await save('general', {displayName: 'Home server'}), {
    saved: true, restarting: false, settings: await settings.get(),
  });
  await save('energy', {plug: {...plug, password}, tariff: {preset: 'evn', vat: 0.08}, householdKwh: 250});
  await save('features', {overrides: {gpu: false, docker: null}});
  await save('discovery', {enabled: false});
  assert.deepEqual(await read(), {
    ...initial,
    displayName: 'Home server',
    energy: {units: 'kWh', tapo: {label: 'existing', ...plug, password}, tariff: 'evn', vat: 0.08, householdKwh: 250},
    discovery: {scope: 'lan', enabled: false},
    features: {futureFeature: true, gpu: false},
  });
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  await pending;
  const auditText = await readFile(file, 'utf8');
  assert.deepEqual(auditText.trim().split('\n').map(line => JSON.parse(line)), ['general', 'energy', 'features', 'discovery'].map(target => ({
    at: 123, hostId: null, actor: owner.login, role: 'owner', transport: 'serve', method: 'POST', path: '/api/v1/settings',
    action: 'settings.save', target, outcome: 'ok',
  })));
  assert.ok(!auditText.includes(password));
  await save('general', {displayName: ''});
  assert.ok(!Object.hasOwn(await read(), 'displayName'));
  await pending;
});

test('energy updates keep omitted or empty passwords, preserve custom tiers and remove plug and tariff keys', async t => {
  const custom = {tiers: [[100, 2000], [null, 3000]], currency: 'VND'};
  const {settings, read} = await fixture(t, {energy: {tapo: {...plug, password}, tariff: custom}});
  const save = (plugValue, tariff) => settings.post({action: 'save', section: 'energy', plug: plugValue, tariff, householdKwh: 0});

  assert.equal((await save(plug, {preset: 'custom', vat: 0.1})).settings.energy.tariff.preset, 'custom');
  assert.deepEqual((await read()).energy, {tapo: {...plug, password}, tariff: custom, vat: 0.1, householdKwh: 0});
  await save({...plug, password: ''}, {preset: 'flat', pricePerKwh: 2500, currency: 'VND', vat: null});
  assert.deepEqual((await read()).energy, {tapo: {...plug, password}, pricePerKwh: 2500, currency: 'VND', householdKwh: 0});
  const saved = await save(null, {preset: 'none', vat: null});
  assert.equal(saved.settings.energy.plug, null);
  assert.deepEqual((await read()).energy, {currency: 'VND', householdKwh: 0});
});

test('validation rejects invalid fields with friendly errors and leaves file intact', async t => {
  const initial = {other: 42};
  const {settings, read} = await fixture(t, initial);
  const energy = {section: 'energy', plug: {...plug, password}, tariff: {preset: 'flat', pricePerKwh: 3000, currency: 'VND'}, householdKwh: 250};
  for (const [fields, message] of [
    [{section: 'general', displayName: 'too\nnoisy'}, /display name/],
    [{section: 'general', displayName: 'a'.repeat(65)}, /display name/],
    [{...energy, plug: {...plug, host: 'invalid/path', password}}, /hostname/],
    [{...energy, plug: {...plug, email: 'invalid', password}}, /email/],
    [{...energy, plug: {...plug, password: password.repeat(32)}}, /256 characters/],
    [{...energy, tariff: {...energy.tariff, pricePerKwh: Infinity}}, /price per kWh/],
    [{...energy, tariff: {...energy.tariff, currency: '123'}}, /currency/],
    [{...energy, tariff: {...energy.tariff, vat: 1.1}}, /VAT/],
    [{...energy, householdKwh: -1}, /household usage/],
    [{section: 'features', overrides: {unknown: false}}, /supported feature/],
    [{section: 'features', overrides: {gpu: 'auto'}}, /supported feature/],
    [{section: 'discovery', enabled: 'false'}, /discovery/],
    [{section: 'missing'}, /settings section/],
  ]) {
    await assert.rejects(settings.post({action: 'save', ...fields}), error => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes(password));
      return true;
    });
  }
  assert.deepEqual(await read(), initial);
  assert.equal((await settings.post({action: 'save', section: 'discovery', enabled: false})).saved, true);
});

test('a new config directory is private and only a systemd save schedules an unrefed exit', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const calls = [];
  const exit = code => calls.push(code);
  const manual = await fixture(t, undefined, {exit});
  const systemd = await fixture(t, undefined, {exit, env: {INVOCATION_ID: 'test'}});

  const payload = {action: 'save', section: 'general', displayName: 'Server'};
  assert.equal((await manual.settings.post(payload)).restarting, false);
  assert.equal((await stat(dirname(manual.configPath))).mode & 0o777, 0o700);
  t.mock.timers.tick(500);
  assert.deepEqual(calls, []);

  assert.deepEqual((await systemd.settings.get()).restart, {supported: true});
  assert.equal((await systemd.settings.post(payload)).restarting, true);
  t.mock.timers.tick(499);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [0]);
});

test('test-plug authenticates using matching stored credentials and sanitizes client errors', async t => {
  let failure;
  class FakeClient {
    constructor(options) { assert.deepEqual(options, {...plug, password, timeout: 4000}); }
    async handshake() { if (failure) throw new Error(failure); }
    async request(method) {
      assert.equal(method, 'get_device_info');
      return {model: 'P110M', nickname: Buffer.from('Desk plug').toString('base64')};
    }
  }
  const {settings} = await fixture(t, {energy: {tapo: {...plug, password}}}, {TapoClient: FakeClient});
  const payload = {action: 'test-plug', ...plug};
  assert.deepEqual(await settings.post(payload), {ok: true, model: 'P110M', name: 'Desk plug'});
  await assert.rejects(settings.post({...payload, email: 'other@example.test'}), /Enter a Tapo password/);

  for (const [error, expected] of [
    ['Wrong Tapo email or password', 'The Tapo email or password was not accepted'],
    ['Is Third-Party Compatibility on?', 'Turn on Third-Party Compatibility in the Tapo app'],
    ['ECONNREFUSED', "Couldn't reach a plug at 192.0.2.54"],
  ]) {
    failure = error + ' ' + password;
    await assert.rejects(settings.post({...payload, password}), {message: expected});
  }
});

test('test-plug rejects concurrent tests and resets the ten-per-minute limit at the window boundary', async t => {
  const first = Promise.withResolvers();
  let starts = 0;
  let time = 0;
  class FakeClient {
    async handshake() { if (++starts === 1) await first.promise; }
    async request() { return {model: 'P110M'}; }
  }
  const {settings} = await fixture(t, {}, {TapoClient: FakeClient, now: () => time});
  const payload = {action: 'test-plug', ...plug, password};
  const running = settings.post(payload);
  await assert.rejects(settings.post(payload), {status: 429, message: 'A plug test is already running'});
  first.resolve();
  assert.deepEqual(await running, {ok: true, model: 'P110M', name: null});
  for (let index = 0; index < 9; index++) await settings.post(payload);
  time = 59_999;
  await assert.rejects(settings.post(payload), {status: 429, message: 'Too many plug tests. Try again in a minute'});
  time = 60_000;
  assert.equal((await settings.post(payload)).ok, true);
  assert.equal(starts, 11);
});

test('concurrent fleet origin and settings writes preserve both changes', async t => {
  const {configPath, settings, read} = await fixture(t, {port: 9876});
  const fleet = createFleetOrigins({configPath});
  const origin = 'https://fleet.example.test';
  await Promise.all([
    fleet.add(origin),
    settings.post({action: 'save', section: 'general', displayName: 'Server'}),
  ]);
  assert.deepEqual(await read(), {port: 9876, access: {allowedOrigins: [origin]}, displayName: 'Server'});
});

test('a stored password is reused only for the same plug host and email', async t => {
  const {settings, read} = await fixture(t, {energy: {tapo: {...plug, password}}});
  const save = plugValue => settings.post({action: 'save', section: 'energy', plug: plugValue, tariff: {preset: 'none'}, householdKwh: 0});
  await assert.rejects(save({...plug, host: '192.0.2.99'}), /Tapo password/);
  await assert.rejects(save({...plug, email: 'other@example.test', password: ''}), /Tapo password/);
  assert.deepEqual((await read()).energy.tapo, {...plug, password});
  await save({...plug, host: '192.0.2.99', password: 'new-password'});
  assert.deepEqual((await read()).energy.tapo, {...plug, host: '192.0.2.99', password: 'new-password'});
});

test('a save that changes nothing is not written and never restarts', async t => {
  const exits = [];
  const {settings, configPath} = await fixture(t, {displayName: 'Kitchen'}, {env: {INVOCATION_ID: 'x'}, exit: code => exits.push(code)});
  const before = (await stat(configPath)).mtimeMs;
  const result = await settings.post({action: 'save', section: 'general', displayName: 'Kitchen'});
  assert.equal(result.restarting, false);
  assert.equal(result.unchanged, true);
  assert.equal((await stat(configPath)).mtimeMs, before);
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.deepEqual(exits, []);
});
