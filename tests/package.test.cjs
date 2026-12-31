const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

function cliIn(cwd, args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd });
}

function scaffold() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-pkg-'));
  const project = path.join(base, 'app');
  const lib = path.join(base, 'mathlib');
  fs.mkdirSync(project);
  fs.mkdirSync(lib);
  fs.writeFileSync(path.join(project, 'krypton.toml'), 'name = "app"\nversion = "0.1.0"\n');
  fs.writeFileSync(path.join(project, 'main.kr'), 'say 1;\n');
  fs.writeFileSync(path.join(lib, 'krypton.toml'), 'name = "mathlib"\nversion = "0.2.0"\n');
  fs.writeFileSync(path.join(lib, 'lib.kr'), 'fn double(n: i64) -> i64 { return n * 2; }\n');
  return { base, project, lib };
}

test('package: add records a local dependency in the manifest and lockfile', () => {
  const { project } = scaffold();
  const res = cliIn(project, ['add', '../mathlib']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Added mathlib 0\.2\.0/);

  const manifest = fs.readFileSync(path.join(project, 'krypton.toml'), 'utf8');
  assert.match(manifest, /\[dependencies\]/);
  assert.match(manifest, /mathlib = \{ path = "\.\.\/mathlib" \}/);

  const lock = JSON.parse(fs.readFileSync(path.join(project, 'krypton.lock'), 'utf8'));
  assert.equal(lock.lockVersion, 1);
  assert.deepEqual(lock.dependencies, [{ name: 'mathlib', path: '../mathlib', version: '0.2.0' }]);
});

test('package: audit passes when manifest and lockfile agree', () => {
  const { project } = scaffold();
  assert.equal(cliIn(project, ['add', '../mathlib']).status, 0);
  const res = cliIn(project, ['audit']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ok \(1 dependencies\)/);
});

test('package: audit detects a lockfile that disagrees with the manifest', () => {
  const { project } = scaffold();
  assert.equal(cliIn(project, ['add', '../mathlib']).status, 0);
  fs.writeFileSync(path.join(project, 'krypton.lock'), JSON.stringify({ lockVersion: 1, dependencies: [] }));
  const res = cliIn(project, ['audit']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /audit:/);
});

test('package: update regenerates the lockfile from the manifest', () => {
  const { project } = scaffold();
  assert.equal(cliIn(project, ['add', '../mathlib']).status, 0);
  fs.writeFileSync(path.join(project, 'krypton.lock'), JSON.stringify({ lockVersion: 1, dependencies: [] }));
  const res = cliIn(project, ['update']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /1 dependencies/);
  assert.equal(cliIn(project, ['audit']).status, 0);
});

test('package: remove deletes the dependency from manifest and lockfile', () => {
  const { project } = scaffold();
  assert.equal(cliIn(project, ['add', '../mathlib']).status, 0);
  const res = cliIn(project, ['remove', 'mathlib']);
  assert.equal(res.status, 0, res.stderr);
  const manifest = fs.readFileSync(path.join(project, 'krypton.toml'), 'utf8');
  assert.doesNotMatch(manifest, /mathlib/);
  const lock = JSON.parse(fs.readFileSync(path.join(project, 'krypton.lock'), 'utf8'));
  assert.deepEqual(lock.dependencies, []);
  assert.equal(cliIn(project, ['audit']).status, 0);
});

test('package: removing an unknown dependency is an error', () => {
  const { project } = scaffold();
  const res = cliIn(project, ['remove', 'nope']);
  assert.equal(res.status, 1);
  assert.match(res.stderr + res.stdout, /KRY2006/);
});

test('package: add with a missing path or missing argument is an error', () => {
  const { project } = scaffold();
  const missing = cliIn(project, ['add', '../does-not-exist']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr + missing.stdout, /KRY2006/);
  const noArg = cliIn(project, ['add']);
  assert.equal(noArg.status, 1);
  assert.match(noArg.stderr + noArg.stdout, /KRY2006/);
});

test('package: audit without a manifest is an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-nomanifest-'));
  const res = cliIn(dir, ['audit']);
  assert.equal(res.status, 1);
  assert.match(res.stderr + res.stdout, /KRY2006/);
});

test('package: a malformed manifest is rejected with KRY2006', () => {
  const { project } = scaffold();
  fs.writeFileSync(path.join(project, 'krypton.toml'), 'this is not toml at all\n');
  const res = cliIn(project, ['audit']);
  assert.equal(res.status, 1);
  assert.match(res.stderr + res.stdout, /KRY2006/);
});
