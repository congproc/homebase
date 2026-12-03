import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import test from 'node:test';
import {
  BUCKET_MS, DEFAULT_BUDGET_BYTES, DEFAULT_RETENTION, isSnapshotExpired,
  measureBytes, mergeRollupSample, normalizeRetention, pruneRollupsForBudget,
  sanitizeDashboardSnapshot, statMean,
} from '../src/lib/offline-model.mjs';

test('sanitizeDashboardSnapshot strips tokens, credentials, logs, processes and keeps 15m numeric history', () => {
  const now = 1_800_000_000_000;
  const raw = {
    at: now,
    hostname: 'cong-home',
    platform: 'Linux 7.0',
    cores: 16,
    cpu: 24.5,
    memory: {used: 8e9, total: 32e9, percent: 25},
    disk: {used: 100e9, total: 500e9, percent: 20},
    uptime: 86400,
    load: [1.2, 1.0, 0.9],
    token: 'super-secret-per-process-token',
    password: 'never-cache-password',
    processes: [{pid: 1, name: 'secret-cmd --api-key=xyz'}],
    events: [{at: now, message: 'private log message'}],
    interfaces: [{name: 'eth0', address: '192.168.1.10'}],
    energy: {configured: true, available: true, watts: 42.3, today: 950, currency: 'USD', tapo: {email: 'a@b', password: 'tapo-secret'}},
    aiLimits: [{agent: 'claude', maxPercent: 62, level: 'ok', oauthToken: 'tok_secret'}],
    containers: {available: true, items: [{ID: 'abc', Names: 'web', Image: 'nginx', State: 'running', Status: 'Up 2h', Env: ['SECRET=1']}]},
    sessions: {available: true, items: [{name: 'dev', windows: 2, attached: 1, created: 100, capture: 'terminal secret output'}]},
    history: [
      {at: now - 20 * 60_000, cpu: 99, memory: 99, rx: 0, tx: 0, download: 0, upload: 0},
      {at: now - 5 * 60_000, cpu: 18, memory: 24, rx: 10, tx: 20, download: 5, upload: 2, secret: 'drop'},
    ],
  };

  const clean = sanitizeDashboardSnapshot(raw);
  assert.ok(clean);
  assert.equal(clean.cached, true);
  assert.equal(clean.hostname, 'cong-home');
  assert.equal(clean.cpu, 24.5);
  assert.equal(clean.history.length, 1);
  assert.equal(clean.history[0].cpu, 18);
  assert.deepEqual(clean.processes, []);
  assert.deepEqual(clean.events, []);
  assert.deepEqual(clean.interfaces, []);

  const serialized = JSON.stringify(clean);
  for (const forbidden of ['super-secret-per-process-token', 'never-cache-password', 'api-key=xyz', 'private log message', 'tapo-secret', 'tok_secret', 'SECRET=1', 'terminal secret output']) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
});

test('mergeRollupSample computes min/max/mean across buckets and tracks peak AI and energy', () => {
  const base = 1_800_000_000_000;
  const r1 = mergeRollupSample(null, 'host-1', '1m', {at: base + 1000, cpu: 10, memory: 40, disk: 60, power: 30, aiPeak: 40, energyWh: 100});
  const r2 = mergeRollupSample(r1, 'host-1', '1m', {at: base + 20_000, cpu: 30, memory: 50, disk: 62, power: 50, aiPeak: 75, energyWh: 120});

  assert.equal(r2.bucket, Math.floor((base + 1000) / BUCKET_MS['1m']) * BUCKET_MS['1m']);
  assert.deepEqual(r2.cpu, {min: 10, max: 30, sum: 40, count: 2});
  assert.equal(statMean(r2.cpu), 20);
  assert.equal(statMean(r2.memory), 45);
  assert.equal(r2.aiPeak, 75);
  assert.equal(r2.energyWh, 120);
  assert.ok(r2.bytes > 0);
});

test('pruneRollupsForBudget drops expired windows and enforces budget by pruning oldest tiers first', () => {
  const now = 1_800_000_000_000;
  const expired1m = mergeRollupSample(null, 'h1', '1m', {at: now - 25 * 3600_000, cpu: 10, memory: 20});
  const old1m = mergeRollupSample(null, 'h1', '1m', {at: now - 10 * 3600_000, cpu: 15, memory: 25});
  const new1m = mergeRollupSample(null, 'h1', '1m', {at: now - 60_000, cpu: 20, memory: 30});
  const keep15m = mergeRollupSample(null, 'h1', '15m', {at: now - 2 * 86_400_000, cpu: 25, memory: 35});
  const keep1d = mergeRollupSample(null, 'h1', '1d', {at: now - 10 * 86_400_000, cpu: 30, memory: 40, energyWh: 500});

  const all = [expired1m, old1m, new1m, keep15m, keep1d];
  const byRetention = pruneRollupsForBudget(all, {now, retention: DEFAULT_RETENTION});
  assert.equal(byRetention.kept.length, 4);
  assert.equal(byRetention.dropped.length, 1);
  assert.equal(byRetention.dropped[0].bucket, expired1m.bucket);

  // Force tight budget so oldest 1m buckets get pruned before 15m/1d
  const tightBudget = measureBytes(keep15m) + measureBytes(keep1d) + measureBytes(new1m) + 10;
  const byBudget = pruneRollupsForBudget([old1m, new1m, keep15m, keep1d], {
    now,
    retention: {budgetBytes: DEFAULT_BUDGET_BYTES},
    assetBytes: DEFAULT_BUDGET_BYTES - tightBudget,
    snapshotBytes: 0,
  });
  assert.equal(byBudget.dropped.some(r => r.bucket === old1m.bucket && r.tier === '1m'), true);
  assert.equal(byBudget.kept.some(r => r.tier === '1d'), true);
  assert.ok(byBudget.rollupBytes <= tightBudget);
});

test('snapshot expiration and retention normalization enforce bounds', () => {
  const now = 1_800_000_000_000;
  assert.equal(isSnapshotExpired({updatedAt: now - 1000, expiresAt: now + 1000}, now), false);
  assert.equal(isSnapshotExpired({updatedAt: now - 2000, expiresAt: now - 1}, now), true);
  assert.equal(isSnapshotExpired(null, now), true);

  const clamped = normalizeRetention({budgetBytes: 999_999_999, snapshotTtlHours: 0, keep1dDays: 999});
  assert.equal(clamped.budgetBytes, DEFAULT_BUDGET_BYTES);
  assert.equal(clamped.snapshotTtlHours, 1);
  assert.equal(clamped.keep1dDays, 365);
});

test('built service worker precaches app shell and lazy chunks and never caches /api/', () => {
  const swUrl = new URL('../dist/sw.js', import.meta.url);
  if (!existsSync(swUrl)) return;
  const sw = readFileSync(swUrl, 'utf8');
  assert.match(sw, /CACHE_NAME = "homebase-app-[0-9a-f]{12}"/);
  assert.ok(sw.includes('"/index.html"'));
  assert.ok(sw.includes('"/fleet.html"'));
  assert.ok(sw.includes('"/fleet"'));
  assert.ok(sw.includes("url.pathname.startsWith('/api/')"));
  assert.match(sw, /\/assets\/HostPanels-[^"]+\.js/);
  assert.match(sw, /\/assets\/fleet-[^"]+\.js/);
});
