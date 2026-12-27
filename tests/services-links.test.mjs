import assert from 'node:assert/strict';
import test from 'node:test';
import {parseListeningSockets, resolveServiceEndpoints} from '../server/services.mjs';

test('parseListeningSockets extracts host addresses, ports, loopback flag, and PIDs', () => {
  const sample = [
    'LISTEN 0 511 127.0.0.1:8787 0.0.0.0:* users:(("node",pid=100,fd=22))',
    'LISTEN 0 4096 0.0.0.0:3000 0.0.0.0:* users:(("python3",pid=201,fd=5),("python3",pid=202,fd=5))',
    'LISTEN 0 128 *:8080 *:* users:(("caddy",pid=300,fd=7))',
    'LISTEN 0 128 [::1]:5173 [::]:* users:(("vite",pid=400,fd=19))',
    'LISTEN 0 128 [::]:11434 [::]:*',
    'LISTEN 0 128 127.0.0.53%lo:53 0.0.0.0:*',
    'LISTEN 0 128 [::ffff:127.0.0.1]:9000 [::]:* users:(("app",pid=500,fd=4))',
    'LISTEN 0 128 100.64.0.5:8081 0.0.0.0:* users:(("app",pid=600,fd=4))',
  ].join('\n');

  const sockets = parseListeningSockets(sample);
  assert.equal(sockets.length, 8);
  assert.deepEqual(sockets[0], {address: '127.0.0.1', port: 8787, loopback: true, pids: [100]});
  assert.deepEqual(sockets[1], {address: '0.0.0.0', port: 3000, loopback: false, pids: [201, 202]});
  assert.deepEqual(sockets[2], {address: '*', port: 8080, loopback: false, pids: [300]});
  assert.deepEqual(sockets[3], {address: '::1', port: 5173, loopback: true, pids: [400]});
  assert.deepEqual(sockets[4], {address: '::', port: 11434, loopback: false, pids: []});
  assert.deepEqual(sockets[5], {address: '127.0.0.53', port: 53, loopback: true, pids: []});
  assert.deepEqual(sockets[6], {address: '::ffff:127.0.0.1', port: 9000, loopback: true, pids: [500]});
  assert.deepEqual(sockets[7], {address: '100.64.0.5', port: 8081, loopback: false, pids: [600]});
});

test('resolveServiceEndpoints detects user service port via cgroup PIDs and maps Serve / direct tailnet links', () => {
  const sockets = parseListeningSockets([
    'LISTEN 0 511 127.0.0.1:8787 0.0.0.0:* users:(("node",pid=100,fd=22))',
    'LISTEN 0 4096 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=202,fd=8))',
    'LISTEN 0 4096 0.0.0.0:8080 0.0.0.0:* users:(("uvicorn",pid=305,fd=9))',
    'LISTEN 0 128 127.0.0.1:11434 0.0.0.0:*',
    'LISTEN 0 128 0.0.0.0:9090 0.0.0.0:*',
  ].join('\n'));
  const serveRoutes = [
    {url: 'https://box.tail123.ts.net:8443/', port: null, public: false, site: 'homebase'},
    {url: 'https://box.tail123.ts.net:8444/', port: 3000, public: false, site: null},
    {url: 'https://box.tail123.ts.net/public', port: 9090, public: true, site: null},
  ];
  const common = {sockets, tailnetHost: 'box.tail123.ts.net', serveRoutes, homebaseOrigin: 'https://box.tail123.ts.net:8443'};

  // Homebase self service uses Serve route without trailing root slash.
  const hb = resolveServiceEndpoints({id: 'user:homebase.service', pid: 100, port: 8787, url: 'http://127.0.0.1:8787', state: 'active'}, common);
  assert.deepEqual(hb, {
    port: 8787,
    ports: [8787],
    localOnly: true,
    url: 'http://127.0.0.1:8787',
    tailnetUrl: 'https://box.tail123.ts.net:8443',
    tailnetKind: 'serve',
  });

  // Unconfigured user service with child PID in cgroup + Tailscale Serve route.
  const served = resolveServiceEndpoints({id: 'user:app.service', pid: 200, state: 'active'}, {...common, pids: [200, 202]});
  assert.deepEqual(served, {
    port: 3000,
    ports: [3000],
    localOnly: true,
    url: 'http://127.0.0.1:3000',
    tailnetUrl: 'https://box.tail123.ts.net:8444',
    tailnetKind: 'serve',
  });

  // Unconfigured user service bound to 0.0.0.0 gets direct tailnet link.
  const direct = resolveServiceEndpoints({id: 'user:api.service', pid: 305, state: 'active'}, common);
  assert.deepEqual(direct, {
    port: 8080,
    ports: [8080],
    localOnly: false,
    url: 'http://127.0.0.1:8080',
    tailnetUrl: 'http://box.tail123.ts.net:8080',
    tailnetKind: 'direct',
  });

  // Loopback-only configured service without Serve route has no tailnetUrl.
  const localOnly = resolveServiceEndpoints({id: 'system:ollama.service', port: 11434, url: 'http://127.0.0.1:11434', state: 'active'}, common);
  assert.deepEqual(localOnly, {
    port: 11434,
    ports: [11434],
    localOnly: true,
    url: 'http://127.0.0.1:11434',
  });

  // System unit with unowned listening socket matching --port in ExecStart + Funnel route.
  const sysExec = resolveServiceEndpoints({id: 'system:metrics.service', state: 'active'}, {
    ...common,
    execStart: '{ path=/usr/bin/metrics ; argv[]=/usr/bin/metrics --port=9090 ; }',
  });
  assert.deepEqual(sysExec, {
    port: 9090,
    ports: [9090],
    localOnly: false,
    url: 'http://127.0.0.1:9090',
    tailnetUrl: 'https://box.tail123.ts.net/public',
    tailnetKind: 'funnel',
  });

  // Configured remoteUrl template resolves {hostname}, and is omitted when tailnetHost is unavailable.
  const customRemote = resolveServiceEndpoints({id: 'user:custom.service', port: 4000, url: 'http://127.0.0.1:4000', remoteUrl: 'https://{hostname}:9443/ui', state: 'active'}, common);
  assert.equal(customRemote.tailnetUrl, 'https://box.tail123.ts.net:9443/ui');
  assert.equal(customRemote.tailnetKind, 'configured');
  const unresolvedRemote = resolveServiceEndpoints({id: 'user:custom.service', port: 4000, url: 'http://127.0.0.1:4000', remoteUrl: 'https://{hostname}:9443/ui', state: 'active'}, {...common, tailnetHost: null});
  assert.equal(unresolvedRemote.tailnetUrl, undefined);
});
