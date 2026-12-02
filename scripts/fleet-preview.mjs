#!/usr/bin/env node
// Dev-only visual preview of the /fleet page. It loads the built page (dist/) in a
// headless browser at phone and desktop sizes, with every machine and card state
// faked through request interception. Nothing real is contacted, and no server is started.
/* global localStorage, sessionStorage -- used inside page.addInitScript, which runs in the browser */
// Usage: node scripts/fleet-preview.mjs <out-dir> [playwright-core path] [chromium path]
import {mkdir, readFile} from 'node:fs/promises';
import {extname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const OUT = resolve(process.argv[2] ?? 'fleet-preview');
const PW = process.argv[3] ?? process.env.PLAYWRIGHT_CORE;
const CHROME = process.argv[4] ?? process.env.PREVIEW_CHROME;
if (!PW) throw Error('Pass the playwright-core path (argument 2 or PLAYWRIGHT_CORE)');
const {chromium} = await import(pathToFileURL(join(PW, 'index.mjs')).href);

const TAILNET = 'tail0000.ts.net';
const SELF = `home.${TAILNET}:8443`;
const MIME = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json'};
const id = n => `${n}0000000-aaaa-4bbb-8ccc-${String(n).repeat(12).slice(0, 12)}`;
const summary = (hostId, displayName, cpu, mem, disk) => ({protocol: 1, hostId, agentVersion: '2.1.0', generatedAt: Date.now(),
  data: {displayName, uptime: 86400 * 3, cpu: {percent: cpu}, memory: {percent: mem, used: mem * 3.2e8, total: 3.2e10}, disk: disk === null ? null : {percent: disk, used: disk * 2.5e9, total: 2.5e11, mount: '/'}}});

// address → behaviour. "fail" = network/CORS failure. "hang" = slow, so the card stays connecting.
const PEERS = {
  [`nas.${TAILNET}:8443`]: {hostId: id(2), body: summary(id(2), 'nas', 7, 31, 88)},
  [`backup.${TAILNET}:8443`]: {hostId: id(3), body: summary(id(3), 'backup', 64, 82, 97)},
  [`laptop.${TAILNET}:8443`]: {hostId: id(4), status: 403},
  [`old-box.${TAILNET}:8443`]: {hostId: id(5), status: 404},
  [`garage-pi.${TAILNET}:8443`]: {hostId: id(6), fail: true, snapshot: {cpu: 3, memory: 41, disk: 52, at: Date.now() - 3 * 3600e3}},
  [`media.${TAILNET}:8443`]: {hostId: id(7), body: summary(id(9), 'media', 12, 22, 40)},
  [`gpu-rig-with-a-really-long-name.${TAILNET}:8443`]: {hostId: id(8), body: summary(id(8), 'gpu', 100, 99.6, null)},
};

async function serveDist(route, path) {
  const file = join(ROOT, 'dist', path === '/fleet' ? 'fleet.html' : path);
  try {
    await route.fulfill({status: 200, body: await readFile(file), headers: {'content-type': MIME[extname(file)] ?? 'application/octet-stream'}});
  } catch { await route.fulfill({status: 404, body: 'not found'}); }
}

async function install(page, {peers = PEERS, selfDisk = 61, addFails = false} = {}) {
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const json = (status, body) => route.fulfill({status, body: JSON.stringify(body), headers: {'content-type': 'application/json', 'access-control-allow-origin': `https://${SELF}`}});
    if (url.host === SELF) {
      if (url.pathname === '/api/v1/identity') return json(200, {protocol: 1, hostId: id(1), displayName: 'home', agentVersion: '2.1.0'});
      if (url.pathname === '/api/v1/summary') return json(200, summary(id(1), 'home', 18, 47, selfDisk));
      return serveDist(route, url.pathname);
    }
    const peer = peers[url.host];
    if (!peer || peer.fail || (addFails && !PEERS[url.host])) return route.abort('failed');
    if (peer.status) return json(peer.status, {error: {code: 'forbidden', message: 'denied'}});
    if (url.pathname === '/api/v1/identity') return json(200, {protocol: 1, hostId: peer.hostId, displayName: url.host.split('.')[0], agentVersion: '2.1.0'});
    return json(200, peer.body);
  });
}

async function seed(page, peers = PEERS) {
  const registry = Object.entries(peers).map(([address, p], i) => ({address, hostId: p.hostId, displayName: address.split('.')[0], label: i === 0 ? 'NAS (TrueNAS)' : null, addedAt: 1}));
  const snapshots = Object.fromEntries(Object.values(peers).filter(p => p.snapshot).map(p => [p.hostId, p.snapshot]));
  await page.addInitScript(([r, s, self]) => {
    if (sessionStorage.getItem('seeded')) return;
    localStorage.setItem('homebase.fleet.registry.v1', r);
    localStorage.setItem('homebase.fleet.snapshots.v1', s);
    localStorage.setItem('homebase.fleet.self.v1', self);
    sessionStorage.setItem('seeded', '1');
  }, [JSON.stringify(registry), JSON.stringify(snapshots), JSON.stringify({hostId: id(1)})]);
}

const SIZES = {'phone-360': {width: 360, height: 780}, 'phone-390': {width: 390, height: 844}, tablet: {width: 768, height: 1024}, desktop: {width: 1280, height: 860}};
await mkdir(OUT, {recursive: true});
const browser = await chromium.launch(CHROME ? {executablePath: CHROME} : {});
const shots = [];
async function shot(name, size, prepare, act) {
  const context = await browser.newContext({viewport: SIZES[size], deviceScaleFactor: 2, colorScheme: 'dark', isMobile: size.startsWith('phone'), hasTouch: size.startsWith('phone')});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) errors.push(m.text()); });
  await prepare(page);
  await page.goto(`https://${SELF}/fleet`);
  await page.waitForTimeout(1500);
  if (act) await act(page);
  const file = join(OUT, `${name}-${size}.png`);
  await page.screenshot({path: file, fullPage: true});
  shots.push({file, errors});
  await context.close();
}

for (const size of Object.keys(SIZES)) {
  await shot('all-states', size, async p => { await install(p); await seed(p); });
}
await shot('first-run', 'phone-390', async p => { await install(p, {peers: {}}); });
await shot('add-verified', 'phone-390', async p => { await install(p); await seed(p, {}); }, async p => {
  await p.getByRole('button', {name: /add machine/i}).click();
  await p.getByLabel(/tailnet address/i).fill(`NAS.${TAILNET}:8443`);
  await p.getByRole('button', {name: /verify/i}).click(); await p.waitForTimeout(500);
});
await shot('add-cant-reach', 'phone-390', async p => { await install(p, {addFails: true}); await seed(p, {}); }, async p => {
  await p.getByRole('button', {name: /add machine/i}).click();
  await p.getByLabel(/tailnet address/i).fill(`offline.${TAILNET}:8443`);
  await p.getByRole('button', {name: /verify/i}).click(); await p.waitForTimeout(500);
});
await shot('add-invalid', 'phone-360', async p => { await install(p); await seed(p, {}); }, async p => {
  await p.getByRole('button', {name: /add machine/i}).click();
  await p.getByLabel(/tailnet address/i).fill('http://nope/path');
  await p.getByRole('button', {name: /verify/i}).click(); await p.waitForTimeout(300);
});
await shot('edit-mode', 'phone-390', async p => { await install(p); await seed(p); }, async p => {
  await p.getByRole('button', {name: /^edit$/i}).click(); await p.waitForTimeout(200);
});
await shot('remove-confirm', 'phone-360', async p => { await install(p); await seed(p); }, async p => {
  await p.getByRole('button', {name: /^edit$/i}).click();
  await p.getByRole('button', {name: /^remove /i}).first().click(); await p.waitForTimeout(200);
});
await shot('rename', 'phone-360', async p => { await install(p); await seed(p); }, async p => {
  await p.getByRole('button', {name: /^edit$/i}).click();
  await p.getByRole('button', {name: /^rename /i}).first().click(); await p.waitForTimeout(200);
});
await browser.close();
for (const s of shots) console.log(s.file + (s.errors.length ? `  ERRORS: ${s.errors.join(' | ')}` : ''));
