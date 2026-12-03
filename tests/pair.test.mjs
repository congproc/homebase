import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {parseCliArgs, runOriginMutation, runPair} from '../server/cli.mjs';
import {buildPairingPayload, buildPairingUrl, parseHttpsOrigin} from '../server/pair.mjs';

const hostId = '550e8400-e29b-41d4-a716-446655440000';
const endpoint = 'https://cong-chan-linux.tail7113f8.ts.net:8443';
const fleetOrigin = 'https://cong-home.tail7113f8.ts.net:8443';

test('parseHttpsOrigin accepts only exact HTTPS origins without credentials or paths', () => {
  assert.equal(parseHttpsOrigin(endpoint), endpoint);
  assert.equal(parseHttpsOrigin('https://nas.tail1234.ts.net'), 'https://nas.tail1234.ts.net');
  for (const bad of [
    undefined, '', 'http://a.ts.net', 'https://a.ts.net/', 'https://a.ts.net/path',
    'https://*.ts.net', 'https://user:pass@a.ts.net', 'https://a.ts.net?x=1', 'https://a.ts.net#h',
  ]) {
    assert.equal(parseHttpsOrigin(bad), null, String(bad));
  }
});

test('buildPairingPayload and buildPairingUrl emit secret-free fragment URLs', () => {
  const payload = buildPairingPayload({
    hostId,
    displayName: '  cong-chan-linux  ',
    endpoint,
    token: 'must-not-appear',
    password: 'secret',
  });
  assert.deepEqual(payload, {protocol: 1, hostId, displayName: 'cong-chan-linux', endpoint});
  assert.ok(Object.isFrozen(payload));

  const url = buildPairingUrl(payload, fleetOrigin);
  assert.ok(url.startsWith(`${fleetOrigin}/fleet#pair=`));
  assert.equal(url.includes('must-not-appear'), false);
  assert.equal(url.includes('secret'), false);

  const parsed = new URL(url);
  assert.equal(parsed.origin, fleetOrigin);
  assert.equal(parsed.pathname, '/fleet');
  const params = new URLSearchParams(parsed.hash.slice('#pair='.length));
  assert.equal(params.get('v'), '1');
  assert.equal(params.get('endpoint'), endpoint);
  assert.equal(params.get('hostId'), hostId);
  assert.equal(params.get('name'), 'cong-chan-linux');

  assert.throws(() => buildPairingPayload({hostId: 'not-a-uuid', displayName: 'x', endpoint}), /Invalid host identity/);
  assert.throws(() => buildPairingPayload({hostId, displayName: '', endpoint}), /Invalid display name/);
  assert.throws(() => buildPairingPayload({hostId, displayName: 'x', endpoint: 'http://x'}), /HTTPS endpoint/);
});

test('parseCliArgs parses pair flags and rejects unknown options', () => {
  assert.deepEqual(parseCliArgs([]), {command: 'help'});
  assert.deepEqual(parseCliArgs(['--help']), {command: 'help'});
  assert.deepEqual(parseCliArgs(['other']), {command: 'unknown', value: 'other'});
  assert.deepEqual(parseCliArgs(['pair']), {command: 'pair', fleetOrigin: undefined, allow: false, restart: true, json: false, urlOnly: false});
  assert.deepEqual(parseCliArgs(['pair', '--fleet-origin', fleetOrigin, '--allow', '--json']), {
    command: 'pair', fleetOrigin, allow: true, restart: true, json: true, urlOnly: false,
  });
  assert.deepEqual(parseCliArgs(['pair', `--fleet-origin=${fleetOrigin}`, '--url-only', '--no-restart']), {
    command: 'pair', fleetOrigin, allow: false, restart: false, json: false, urlOnly: true,
  });
  assert.deepEqual(parseCliArgs(['allow', fleetOrigin]), {command: 'allow', origin: fleetOrigin, restart: true});
  assert.deepEqual(parseCliArgs(['disallow', fleetOrigin, '--no-restart']), {command: 'disallow', origin: fleetOrigin, restart: false});
  assert.deepEqual(parseCliArgs(['origins', '--json']), {command: 'origins', json: true});
  assert.throws(() => parseCliArgs(['allow']), /requires an exact https/);
  assert.throws(() => parseCliArgs(['pair', '--fleet-origin']), /requires an HTTPS origin/);
  assert.throws(() => parseCliArgs(['pair', '--bogus']), /Unknown option/);
});

test('runPair defaults to first allowedOrigin, prints QR or JSON, and warns when fleetOrigin is not allowed', async () => {
  const loadHostIdentity = async () => ({hostId, displayName: 'cong-chan-linux'});
  const baseConfig = {
    configPath: '~/.config/homebase/config.json',
    tailscale: {origin: endpoint},
    access: {allowedOrigins: [fleetOrigin]},
  };

  const jsonOut = JSON.parse(await runPair({json: true, hostConfig: baseConfig, loadHostIdentity}));
  assert.equal(jsonOut.protocol, 1);
  assert.equal(jsonOut.hostId, hostId);
  assert.equal(jsonOut.endpoint, endpoint);
  assert.equal(jsonOut.fleetOrigin, fleetOrigin);
  assert.ok(jsonOut.pairingUrl.startsWith(`${fleetOrigin}/fleet#pair=`));

  const urlOut = await runPair({urlOnly: true, hostConfig: baseConfig, loadHostIdentity});
  assert.equal(urlOut, jsonOut.pairingUrl);

  const termOut = await runPair({hostConfig: baseConfig, loadHostIdentity});
  assert.ok(termOut.includes('█'));
  assert.ok(termOut.includes(hostId));
  assert.equal(termOut.includes('not yet in this host'), false);

  const otherFleet = 'https://other-hub.tail7113f8.ts.net:8443';
  const warnOut = await runPair({fleetOrigin: otherFleet, hostConfig: baseConfig, loadHostIdentity});
  assert.ok(warnOut.includes(`not yet in this host's access.allowedOrigins`));
  assert.ok(warnOut.includes(`homebase allow ${otherFleet}`));

  await assert.rejects(
    () => runPair({hostConfig: {tailscale: {}, access: {allowedOrigins: []}}, loadHostIdentity}),
    /Tailscale HTTPS origin is not configured/,
  );
});

test('runOriginMutation and runPair --allow persist allowedOrigins and restart service', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hb-cli-pair-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({tailscale: {origin: endpoint}}));

  let restarts = 0;
  const restartService = async () => { restarts++; return true; };

  const addedMsg = await runOriginMutation({action: 'add', origin: fleetOrigin, configPath, restartService});
  assert.match(addedMsg, /Allowed .* and restarted Homebase/);
  assert.equal(restarts, 1);

  const removedMsg = await runOriginMutation({action: 'remove', origin: fleetOrigin, configPath, restartService});
  assert.match(removedMsg, /Removed .* and restarted Homebase/);
  assert.equal(restarts, 2);

  const pairOut = await runPair({
    fleetOrigin,
    allow: true,
    configPath,
    restartService,
    hostConfig: {tailscale: {origin: endpoint}, access: {allowedOrigins: []}},
    loadHostIdentity: async () => ({hostId, displayName: 'cong-chan-linux'}),
  });
  assert.match(pairOut, /Added .* and restarted Homebase/);
  assert.equal(restarts, 3);
  const saved = JSON.parse(await readFile(configPath, 'utf8'));
  assert.deepEqual(saved.access.allowedOrigins, [fleetOrigin]);
});
