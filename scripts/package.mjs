// Build release/homebase-<version>.tar.gz (+ .sha256) with no npm runtime dependencies.
import {execFileSync} from 'node:child_process';
import {cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const {name: n, version, description, engines, type, license} = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const name = `homebase-${version}`, out = path.join(root, 'release'), stage = path.join(out, name);

execFileSync(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'build'], {cwd: root, stdio: 'inherit'});
rmSync(stage, {recursive: true, force: true}); mkdirSync(stage, {recursive: true});
for (const f of ['server', 'dist', 'system', 'truenas', 'install.sh', 'uninstall.sh', 'config.example.json', 'README.md', 'LICENSE', '.dockerignore'])
  cpSync(path.join(root, f), path.join(stage, f), {recursive: true, filter: src => !/__pycache__|\.pyc$|truenas\/secrets|truenas\/\.env/.test(src)});
mkdirSync(path.join(stage, 'docs'), {recursive: true});
for (const doc of ['TRUENAS-BRIDGE.md', 'MIGRATION-AND-ROLLBACK.md', 'THREAT-MODEL.md']) {
  const src = path.join(root, 'docs', doc);
  try { cpSync(src, path.join(stage, 'docs', doc)); } catch {}
}
writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
  name: n,
  version,
  description,
  engines,
  type,
  license,
  bin: {homebase: 'server/cli.mjs'},
  scripts: {
    start: 'node server/index.mjs',
    'start:truenas': 'node server/truenas-bridge.mjs',
    pair: 'node server/cli.mjs pair',
    'pair:truenas': 'node server/truenas-bridge.mjs --pair',
  },
}, null, 2) + '\n');
for (const f of ['install.sh', 'uninstall.sh', 'server/cli.mjs', 'server/truenas-bridge.mjs', 'system/install-power.py', 'system/homebase-power', 'system/server-smart-sleep', 'system/server-night-sleep', 'truenas/setup.sh']) chmodSync(path.join(stage, f), 0o755);

const tarball = path.join(out, `${name}.tar.gz`);
execFileSync('tar', ['--owner=0', '--group=0', '--numeric-owner', '--sort=name', '-czf', tarball, '-C', out, name]);
const sum = createHash('sha256').update(readFileSync(tarball)).digest('hex');
writeFileSync(`${tarball}.sha256`, `${sum}  ${name}.tar.gz\n`);
rmSync(stage, {recursive: true});
console.log(`\n${path.relative(root, tarball)}\nsha256 ${sum}`);
