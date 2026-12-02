import assert from 'node:assert/strict';
import test from 'node:test';
import {createDiscovery, extractCandidates, tailnetSuffixFromDns} from '../server/discovery.mjs';

const sampleStatus = {
  MagicDNSSuffix: 'tail7113f8.ts.net',
  Self: {
    DNSName: 'cong-home.tail7113f8.ts.net.',
    HostName: 'cong-chan-linux',
    OS: 'linux',
    Online: true,
    TailscaleIPs: ['100.64.0.1'],
  },
  Peer: {
    'node-linux-online': {
      DNSName: 'cong-chan-linux.tail7113f8.ts.net.',
      HostName: 'sts-linux',
      OS: 'linux',
      Online: true,
      TailscaleIPs: ['100.64.0.2'],
      PublicKey: 'nodekey:secret',
    },
    'node-mac-online': {
      DNSName: 'macbook.tail7113f8.ts.net.',
      HostName: 'macbook',
      OS: 'macOS',
      Online: true,
    },
    'node-nas-offline': {
      DNSName: 'truenas-scale.tail7113f8.ts.net.',
      HostName: 'truenas-scale',
      OS: 'linux',
      Online: false,
    },
    'node-iphone': {
      DNSName: 'iphone.tail7113f8.ts.net.',
      HostName: 'iphone',
      OS: 'iOS',
      Online: true,
    },
    'node-android': {
      DNSName: 'pixel.tail7113f8.ts.net.',
      HostName: 'pixel',
      OS: 'android',
      Online: true,
    },
    'node-expired': {
      DNSName: 'old-box.tail7113f8.ts.net.',
      HostName: 'old-box',
      OS: 'linux',
      Online: true,
      Expired: true,
    },
    'node-sharee': {
      DNSName: 'shared-box.tail7113f8.ts.net.',
      HostName: 'shared-box',
      OS: 'linux',
      Online: true,
      ShareeNode: true,
    },
    'node-other-tailnet': {
      DNSName: 'friend.tail999999.ts.net.',
      HostName: 'friend',
      OS: 'linux',
      Online: true,
    },
    'node-funnel': {
      DNSName: 'funnel.tail7113f8.ts.net.',
      HostName: 'funnel-ingress-node',
      OS: 'linux',
      Online: true,
    },
  },
};

test('tailnetSuffixFromDns validates MagicDNS hostnames', () => {
  assert.equal(tailnetSuffixFromDns('cong-home.tail7113f8.ts.net.'), 'tail7113f8.ts.net');
  assert.equal(tailnetSuffixFromDns('a.b.c.ts.net'), 'b.c.ts.net');
  for (const bad of [null, '', 'localhost', 'foo.ts.net', '100.64.0.1', 'bad host.tail1.ts.net', 'a..ts.net']) {
    assert.equal(tailnetSuffixFromDns(bad), null, String(bad));
  }
});

test('extractCandidates filters to safe same-tailnet peers without leaking IPs or keys', () => {
  const result = extractCandidates(sampleStatus, {remoteOrigin: 'https://cong-home.tail7113f8.ts.net:8443'});
  assert.equal(result.tailnet, 'tail7113f8.ts.net');
  assert.deepEqual(result.candidates, [
    {
      name: 'cong-chan-linux',
      dnsName: 'cong-chan-linux.tail7113f8.ts.net',
      os: 'linux',
      online: true,
      addresses: ['cong-chan-linux.tail7113f8.ts.net:8443', 'cong-chan-linux.tail7113f8.ts.net'],
    },
    {
      name: 'macbook',
      dnsName: 'macbook.tail7113f8.ts.net',
      os: 'macos',
      online: true,
      addresses: ['macbook.tail7113f8.ts.net:8443', 'macbook.tail7113f8.ts.net'],
    },
    {
      name: 'truenas-scale',
      dnsName: 'truenas-scale.tail7113f8.ts.net',
      os: 'linux',
      online: false,
      addresses: ['truenas-scale.tail7113f8.ts.net:8443', 'truenas-scale.tail7113f8.ts.net'],
    },
  ]);

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('100.64.'), false);
  assert.equal(serialized.includes('nodekey:'), false);
});

test('extractCandidates puts 443 first when host uses implicit 443 and caps at 32 peers', () => {
  const peers = {};
  for (let i = 0; i < 40; i++) {
    peers[`p${i}`] = {
      DNSName: `host-${String(i).padStart(2, '0')}.tail7113f8.ts.net.`,
      HostName: `host-${i}`,
      OS: 'linux',
      Online: true,
    };
  }
  const result = extractCandidates({Self: sampleStatus.Self, Peer: peers}, {
    remoteOrigin: 'https://cong-home.tail7113f8.ts.net',
  });
  assert.equal(result.candidates.length, 32);
  assert.deepEqual(result.candidates[0].addresses, [
    'host-00.tail7113f8.ts.net',
    'host-00.tail7113f8.ts.net:8443',
  ]);
});

test('createDiscovery respects enabled flag, caches briefly, supports refresh and handles CLI errors', async t => {
  let now = 1000;
  const execTailscale = t.mock.fn(async () => JSON.stringify(sampleStatus));

  const disabled = createDiscovery({enabled: false, execTailscale});
  assert.deepEqual(await disabled.list(), {enabled: false, available: false, tailnet: null, candidates: []});
  assert.equal(execTailscale.mock.callCount(), 0);

  const discovery = createDiscovery({
    enabled: true,
    remoteOrigin: 'https://cong-home.tail7113f8.ts.net:8443',
    execTailscale,
    now: () => now,
  });
  const first = await discovery.list();
  assert.equal(first.available, true);
  assert.equal(first.candidates.length, 3);
  assert.equal(execTailscale.mock.callCount(), 1);

  now += 5000;
  await discovery.list();
  assert.equal(execTailscale.mock.callCount(), 1);

  await discovery.list({refresh: true});
  assert.equal(execTailscale.mock.callCount(), 2);

  const unavailable = createDiscovery({execTailscale: async () => null});
  const missing = await unavailable.list();
  assert.equal(missing.available, false);
  assert.deepEqual(missing.candidates, []);
  assert.match(missing.error, /Tailscale/);

  const corrupt = createDiscovery({execTailscale: async () => '{bad'});
  assert.equal((await corrupt.list()).available, false);
});
