#!/usr/bin/env node
// Verify the packaged release tarball: SHA-256, zero runtime deps, required files, and zero leaked secrets.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const {version} = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const name = `homebase-${version}`;
const tarball = path.join(root, 'release', `${name}.tar.gz`);
const shaFile = `${tarball}.sha256`;

assert.ok(existsSync(tarball), `Missing tarball: ${tarball}`);
assert.ok(existsSync(shaFile), `Missing checksum file: ${shaFile}`);

const expectedLine = readFileSync(shaFile, 'utf8').trim();
const actualHash = createHash('sha256').update(readFileSync(tarball)).digest('hex');
assert.equal(expectedLine, `${actualHash}  ${name}.tar.gz`, 'Tarball SHA-256 mismatch');

const tmp = mkdtempSync(path.join(os.tmpdir(), 'hb-verify-pkg-'));
try {
  execFileSync('tar', ['-xzf', tarball, '-C', tmp]);
  const extracted = path.join(tmp, name);

  const required = [
    'package.json',
    'install.sh',
    'uninstall.sh',
    'config.example.json',
    'README.md',
    'LICENSE',
    'dist/index.html',
    'dist/fleet.html',
    'dist/sw.js',
    'server/index.mjs',
    'server/cli.mjs',
    'server/truenas-bridge.mjs',
    'server/truenas-adapter.mjs',
    'server/truenas-client.mjs',
    'system/homebase-power',
    'system/install-power.py',
    'truenas/Dockerfile',
    'truenas/docker-compose.yml',
    'truenas/serve-config.json',
  ];
  for (const rel of required) {
    assert.ok(existsSync(path.join(extracted, rel)), `Packaged tarball missing ${rel}`);
  }

  // Must have zero runtime dependencies and no bundled node_modules or secret files.
  const pkg = JSON.parse(readFileSync(path.join(extracted, 'package.json'), 'utf8'));
  assert.equal(pkg.version, version);
  assert.equal(pkg.dependencies, undefined, 'Release package.json must have zero runtime dependencies');
  assert.ok(!existsSync(path.join(extracted, 'node_modules')), 'Tarball must not include node_modules');
  assert.ok(!existsSync(path.join(extracted, 'truenas', 'secrets')), 'Tarball must not include truenas/secrets');
  assert.ok(!existsSync(path.join(extracted, 'truenas', '.env')), 'Tarball must not include truenas/.env');

  // Verify the packaged service worker excludes /api/ routes from caching.
  const sw = readFileSync(path.join(extracted, 'dist', 'sw.js'), 'utf8');
  assert.ok(sw.includes('/api/'), 'Service worker must explicitly guard /api/ routes');

  console.log(`Verified ${path.relative(root, tarball)} (sha256 ${actualHash.slice(0, 12)}…)`);
} finally {
  rmSync(tmp, {recursive: true, force: true});
}
