import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {chmod, lstat, mkdtemp, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {requestAccess, peerUid} from '../server/access.mjs';
import {config} from '../server/config.mjs';

const origin = 'https://server.example.ts.net:8443', owner = 'owner@example.com', SELF = 1000;
const remoteHost = 'server.example.ts.net:8443';
const check = (headers, options) => requestAccess(headers, {transport: 'tcp', uid: SELF, selfUid: SELF, remoteOrigin: origin, owner, ...options});
const local = {host: '127.0.0.1:8787'};
const tailnet = {host: 'localhost', 'x-forwarded-host': remoteHost, origin, 'tailscale-user-login': owner};
const tcpTailnet = {host: remoteHost, origin, 'tailscale-user-login': owner};
const localActor = {allowed: true, actor: {kind: 'local', login: null, transport: 'tcp'}};
const tailnetActor = {allowed: true, actor: {kind: 'tailnet', login: owner, transport: 'serve'}};
const migrationError = {allowed: false, error: `Remote access now uses a private socket. On the server run once: sudo tailscale serve --bg --https=8443 unix:${config.tailscale.socket}`};
const forgedError = {allowed: false, error: 'Forged identity header'};
const hostError = {allowed: false, error: 'Unrecognized dashboard host'};
const serveHostError = {...hostError, attemptedLogin: owner};

test('the owner account can use the dashboard on loopback', () => {
  assert.deepEqual(check(local), localActor);
  assert.deepEqual(check({...local, origin: 'http://127.0.0.1:8787'}), localActor);
});
test('other local accounts are refused even with a loopback Host', () => {
  for (const uid of [0, 113, 65534]) assert.equal(check(local, {uid}).allowed, false);
  assert.equal(check(local, {uid: 0, selfUid: 0}).allowed, false);
});
test('a peer whose account cannot be determined is refused', () => {
  for (const uid of [null, undefined, -1]) assert.equal(check(local, {uid}).allowed, false);
});
test('root cannot forge the owner identity on the loopback TCP listener', () => assert.deepEqual(check(tcpTailnet, {uid: 0}), migrationError));
test('the legacy Serve target denial uses the origin HTTPS port and configured Unix socket', () => {
  for (const [host, port] of [[remoteHost, 8443], ['server.example.ts.net', 443]]) {
    assert.deepEqual(check({...tcpTailnet, host}, {remoteOrigin: `https://${host}`, socketPath: '/custom/serve.sock'}), {allowed: false,
      error: `Remote access now uses a private socket. On the server run once: sudo tailscale serve --bg --https=${port} unix:/custom/serve.sock`});
  }
});
test('the owner account cannot supply any Tailscale header over TCP', () => {
  for (const header of ['tailscale-user-login', 'tailscale-user-name', 'Tailscale-Other']) {
    assert.deepEqual(check({...local, [header]: ''}), forgedError);
  }
});
test('TCP ignores X-Forwarded-Host and validates Host', () => {
  assert.deepEqual(check({...local, 'x-forwarded-host': remoteHost}), localActor);
  assert.deepEqual(check({host: 'evil.example', 'x-forwarded-host': local.host}), hostError);
  assert.deepEqual(check({host: remoteHost, 'x-forwarded-host': local.host}), migrationError);
});
test('the authorized tailnet account can use Serve without a peer UID', () => {
  assert.deepEqual(check(tailnet, {transport: 'serve', uid: undefined}), tailnetActor);
  assert.deepEqual(check({...tailnet, origin: undefined}, {transport: 'serve', uid: undefined}), tailnetActor);
});
test('Serve also accepts a preserved remote Host with the matching X-Forwarded-Host', () => {
  assert.deepEqual(check({...tailnet, host: remoteHost}, {transport: 'serve'}), tailnetActor);
});
test('Serve rejects a missing X-Forwarded-Host even when Host is the remote host', () => {
  assert.deepEqual(check(tcpTailnet, {transport: 'serve'}), serveHostError);
});
test('Serve rejects an unexpected X-Forwarded-Host even when Host is the remote host', () => {
  for (const forwardedHost of ['evil.example', 'server.example.ts.net:443', `${remoteHost}, evil.example`]) {
    assert.deepEqual(check({...tailnet, host: remoteHost, 'x-forwarded-host': forwardedHost}, {transport: 'serve'}), serveHostError, forwardedHost);
  }
});
test('unidentified or other tailnet users are rejected', () => {
  const denied = {allowed: false, error: 'Access requires your authorized Tailscale account'};
  for (const login of [undefined, '', ['other@example.com']]) {
    assert.deepEqual(check({...tailnet, 'tailscale-user-login': login}, {transport: 'serve'}), denied);
  }
  const login = 'other@example.com';
  assert.deepEqual(check({...tailnet, 'tailscale-user-login': login}, {transport: 'serve'}), {...denied, attemptedLogin: login});
});
test('a Serve-proxied request carrying a loopback Host cannot skip the identity check', () => {
  assert.equal(check(local, {transport: 'serve'}).allowed, false);
  assert.equal(check({...tailnet, host: 'localhost:8787'}, {transport: 'serve'}).allowed, false);
  assert.deepEqual(check({...tailnet, 'tailscale-user-login': undefined}, {transport: 'serve'}), {allowed: false, error: 'Access requires your authorized Tailscale account'});
});
test('another local account cannot claim the tailnet host and forge the identity header', () => assert.deepEqual(check(tcpTailnet, {uid: 113}), migrationError));
test('wrong host and mismatched ports are rejected', () => {
  for (const host of ['evil.example', 'server.example.ts.net', 'server.example.ts.net:443']) {
    assert.deepEqual(check({...tailnet, host}, {transport: 'serve'}), serveHostError);
    assert.deepEqual(check({host}), hostError);
  }
  assert.deepEqual(check({host: 'localhost'}), hostError);
});
test('cross-origin requests are rejected on each transport', () => {
  for (const badOrigin of ['https://evil.example', 'http://127.0.0.1:8787', '']) {
    assert.deepEqual(check({...tailnet, origin: badOrigin}, {transport: 'serve'}), {allowed: false, error: 'Origin denied', attemptedLogin: owner});
  }
  for (const badOrigin of [origin, '']) assert.deepEqual(check({...local, origin: badOrigin}), {allowed: false, error: 'Origin denied'});
});

const fleetOrigin = 'https://other.tail7113f8.ts.net:8443';
const fleetOptions = {transport: 'serve', allowedOrigins: [fleetOrigin]};
const fleetHeaders = {...tailnet, origin: fleetOrigin};
const fleetPaths = ['/api/v1/summary', '/api/v1/identity'];
const originDenied = {allowed: false, error: 'Origin denied', attemptedLogin: owner};

test('allowed origins may read the fleet paths over serve', () => {
  for (const pathname of fleetPaths) {
    for (const method of ['GET', 'OPTIONS']) {
      assert.deepEqual(check(fleetHeaders, {...fleetOptions, method, pathname}), tailnetActor, `${method} ${pathname}`);
    }
  }
});
test('allowed origins are refused outside the fleet read paths', () => {
  for (const [method, pathname] of [
    ['GET', '/api/v1/status'], ['POST', '/api/v1/action'], ['GET', '/api/status'], ['OPTIONS', '/api/v1/status'],
    ['POST', '/api/v1/summary'],
  ]) {
    assert.deepEqual(check(fleetHeaders, {...fleetOptions, method, pathname}), originDenied, `${method} ${pathname}`);
  }
});
test('non-allowed origins stay denied on the fleet paths', () => {
  for (const pathname of fleetPaths) {
    assert.deepEqual(check({...fleetHeaders, origin: 'https://evil.tail7113f8.ts.net:8443'},
      {...fleetOptions, method: 'GET', pathname}), originDenied, pathname);
  }
});
test('the role check still applies to allowed origins', () => {
  const login = 'other@example.com';
  const access = check({...fleetHeaders, 'tailscale-user-login': login},
    {...fleetOptions, roles: {}, method: 'GET', pathname: '/api/v1/summary'});
  assert.deepEqual(access, {allowed: false, error: 'Access requires your authorized Tailscale account', attemptedLogin: login});
});
test('TCP ignores allowedOrigins', () => {
  assert.deepEqual(check({...local, origin: fleetOrigin}, {allowedOrigins: [fleetOrigin], method: 'GET', pathname: '/api/v1/summary'}),
    {allowed: false, error: 'Origin denied'});
});

test('unconfigured remote access fails closed', () => {
  assert.equal(check(tailnet, {transport: 'serve', remoteOrigin: null}).allowed, false);
  assert.equal(check(tailnet, {transport: 'serve', owner: null}).allowed, false);
});
test('omitting transport defaults to TCP', () => {
  const options = {uid: SELF, selfUid: SELF, remoteOrigin: origin, owner};
  assert.deepEqual(requestAccess(local, options), localActor);
  assert.deepEqual(requestAccess(tcpTailnet, options), migrationError);
});
test('an unsupported transport fails closed', () => assert.equal(check(local, {transport: 'other'}).allowed, false));

async function socketFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hb-serve-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return join(dir, 'serve.sock');
}

test('preparing a socket sets its parent mode to 0700', async t => {
  const {prepareServeSocket} = await import('../server/serve-socket.mjs');
  const socketPath = await socketFixture(t), parent = dirname(socketPath);
  await chmod(parent, 0o755);
  assert.equal(await prepareServeSocket(socketPath), socketPath);
  assert.equal((await lstat(parent)).mode & 0o777, 0o700);
});
test('preparing a socket refuses a symlinked parent', async t => {
  const {prepareServeSocket} = await import('../server/serve-socket.mjs');
  const socketPath = await socketFixture(t), parent = dirname(socketPath);
  const link = join(parent, 'link');
  await chmod(parent, 0o755);
  await symlink(parent, link);
  for (const relative of ['serve.sock', '/serve.sock', './serve.sock']) {
    await assert.rejects(prepareServeSocket(`${link}/${relative}`), /symlink/);
  }
  assert.equal((await lstat(parent)).mode & 0o777, 0o755);
});
test('preparing a socket removes a stale socket and preserves a regular file', async t => {
  const {prepareServeSocket, listenServeSocket} = await import('../server/serve-socket.mjs');
  const socketPath = await socketFixture(t), activePath = join(dirname(socketPath), 'active.sock');
  const server = http.createServer();
  await listenServeSocket(server, activePath);
  try { await rename(activePath, socketPath); }
  finally { await new Promise(resolve => server.close(resolve)); }
  assert.equal((await lstat(socketPath)).isSocket(), true);
  await prepareServeSocket(socketPath);
  await assert.rejects(lstat(socketPath), {code: 'ENOENT'});

  await writeFile(socketPath, 'keep');
  await assert.rejects(prepareServeSocket(socketPath), /not a socket/);
  assert.equal((await lstat(socketPath)).isFile(), true);
});
test('a private Unix socket serves HTTP with mode 0600', async t => {
  const {prepareServeSocket, listenServeSocket} = await import('../server/serve-socket.mjs');
  const socketPath = join(dirname(await socketFixture(t)), 'private', 'serve.sock');
  const server = http.createServer((req, res) => {
    const access = check(req.headers, {transport: 'serve', uid: undefined});
    res.writeHead(access.allowed ? 200 : 403).end(access.allowed ? 'OK' : access.error);
  });
  await listenServeSocket(server, await prepareServeSocket(socketPath));
  try {
    assert.equal((await lstat(dirname(socketPath))).mode & 0o777, 0o700);
    assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);
    const response = await new Promise((resolve, reject) => {
      http.request({socketPath, headers: tailnet, agent: false}, res => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => resolve({status: res.statusCode, body}));
        res.on('error', reject);
      }).on('error', reject).end();
    });
    assert.deepEqual(response, {status: 200, body: 'OK'});
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('peerUid resolves the connecting process owner on loopback', async () => {
  const server = http.createServer(async (req, res) => res.end(String(await peerUid(req.socket))));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const body = await fetch(`http://127.0.0.1:${server.address().port}/`).then(r => r.text());
    assert.equal(Number(body), process.getuid());
  } finally { server.close(); }
});
