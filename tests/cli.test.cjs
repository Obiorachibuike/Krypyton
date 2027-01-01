const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

function cli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ROOT, ...opts });
}

test('cli check actually type-checks (regression: v0.1 check skipped semantic analysis)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-cli-'));
  const bad = path.join(dir, 'bad.kr');
  fs.writeFileSync(bad, 'let x: number = "wrong"\n');
  const res = cli(['check', bad]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /KRY3004.*Cannot assign string to number/);
  assert.doesNotMatch(res.stderr, /\n\s+at .*\(/); // no raw stack traces
});

test('cli check passes a valid program and reports no errors', () => {
  const res = cli(['check', 'examples/hello.kr']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /no errors found/);
});

test('cli run interprets, and legacy .cbs files still work', () => {
  assert.equal(cli(['run', 'examples/hello.kr']).stdout.trim(), 'Hello from Krypton!');
  assert.equal(cli(['run', 'examples/hello.cbs']).stdout.trim(), 'Hello from Krypton!');
  assert.equal(cli(['run', 'examples/functions.kr']).stdout.trim().split('\n').join(','), '610,5050');
});

test('cli test runs test_* functions from examples/tests.kr', () => {
  const res = cli(['test', 'examples/tests.kr']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ok test_double_it/);
  assert.match(res.stdout, /2 passed, 0 failed/);
});

test('cli fmt formats in place and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-fmt-'));
  const file = path.join(dir, 'x.kr');
  fs.writeFileSync(file, 'fn f(x:i64)->i64{return x+1;}say f(41);');
  assert.equal(cli(['fmt', file]).status, 0);
  const once = fs.readFileSync(file, 'utf8');
  assert.match(once, /fn f\(x: i64\) -> i64 \{/);
  assert.equal(cli(['fmt', file]).status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), once);
});

test('cli new scaffolds a runnable project and refuses to overwrite', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-new-')), 'proj');
  const res = cli(['new', dir]);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'main.kr')));
  assert.ok(fs.existsSync(path.join(dir, 'krypton.toml')));
  const run = cli(['run', path.join(dir, 'main.kr')]);
  assert.equal(run.stdout.trim(), 'Hello from Krypton!');
  assert.equal(cli(['new', dir]).status, 1);
});

test('cli build --backend c produces a working native executable', { skip: spawnSync('cc', ['--version']).status !== 0 && 'cc not available' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-build-'));
  const exe = path.join(dir, 'prog');
  const res = cli(['build', 'examples/sha256.kr', '--backend', 'c', '-o', exe]);
  assert.equal(res.status, 0, res.stderr);
  const runRes = spawnSync(exe, [], { encoding: 'utf8' });
  assert.match(runRes.stdout, /ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad/);
});

test('cli build --backend cranelift fails cleanly with KRY9001', () => {
  const res = cli(['build', 'examples/hello.kr', '--backend', 'cranelift', '-o', 'unused-out']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /KRY9001/);
});

test('cli version and help', () => {
  assert.match(cli(['version']).stdout, /krypton 0\.5\.1/);
  const help = cli(['help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: krypton/);
});
