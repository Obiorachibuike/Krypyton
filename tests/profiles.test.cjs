const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kr = require('../dist/index.js');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

function parse(src) { return new kr.Parser(kr.tokenize(src)).parse(); }
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');

function cli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ROOT, ...opts });
}

const SHA_SRC = `say sha256("abc");\n`;
const SHA_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

test('profiles: standard profile accepts sha256 and computes the FIPS 180-4 vector', () => {
  const p = parse(SHA_SRC);
  kr.checkProgram(p, { runtimeProfile: 'standard' });
  assert.deepEqual(kr.interpret(p, { runtimeProfile: 'standard' }), [SHA_ABC]);
});

test('profiles: minimal profile rejects sha256 with KRY3101 at check time', () => {
  const p = parse(SHA_SRC);
  let err;
  try { kr.checkProgram(p, { runtimeProfile: 'minimal' }); } catch (e) { err = e; }
  assert.ok(err, 'expected a rejection');
  assert.equal(err.code, 'KRY3101');
});

test('profiles: minimal profile rejects sha256 at interpretation time too', () => {
  const p = parse(SHA_SRC);
  assert.throws(() => kr.interpret(p, { runtimeProfile: 'minimal' }), /KRY3101/);
});

test('profiles: minimal profile still allows core builtins (min/max/abs/len)', () => {
  const p = parse(`say min(2, 3);\nsay max(2, 3);\nsay abs(-5);\nsay len("abcd");\n`);
  kr.checkProgram(p, { runtimeProfile: 'minimal' });
  assert.deepEqual(kr.interpret(p, { runtimeProfile: 'minimal' }), ['2', '3', '5', '4']);
});

test('profiles: minimal C output needs no runtime objects (min builds and runs standalone)', { skip: !HAS_CC }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-min-'));
  const cFile = path.join(dir, 'min.c');
  const exe = path.join(dir, 'min');
  const cSrc = kr.emitC(parse(`say min(2, 3);\n`), 'minimal');
  assert.doesNotMatch(cSrc, /kr_sha256/);
  fs.writeFileSync(cFile, cSrc);
  // Deliberately compile WITHOUT runtime/krypton_runtime.c.
  const b = spawnSync('cc', ['-O2', '-fwrapv', '-o', exe, cFile, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  assert.equal(spawnSync(exe, [], { encoding: 'utf8' }).stdout.trim(), '2');
});

test('profiles: standard C output references the runtime sha256 entry point', () => {
  const cSrc = kr.emitC(parse(SHA_SRC), 'standard');
  assert.match(cSrc, /kr_sha256_hex/);
});

test('profiles: CLI check --runtime minimal rejects sha256 (KRY3101), standard passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-prof-'));
  const file = path.join(dir, 'h.kr');
  fs.writeFileSync(file, SHA_SRC);
  const bad = cli(['check', '--runtime', 'minimal', file]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /KRY3101/);
  const good = cli(['check', '--runtime', 'standard', file]);
  assert.equal(good.status, 0, good.stderr);
});

test('profiles: CLI --profile alias works; unknown profile value is rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-prof-'));
  const file = path.join(dir, 'h.kr');
  fs.writeFileSync(file, SHA_SRC);
  const alias = cli(['run', '--profile=minimal', file]);
  assert.equal(alias.status, 1);
  assert.match(alias.stderr, /KRY3101/);
  const unknown = cli(['check', '--runtime', 'tiny', file]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /KRY2001/);
});

test('profiles: CLI build --backend c --runtime minimal produces a runnable binary', { skip: !HAS_CC }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-prof-cli-'));
  const file = path.join(dir, 'm.kr');
  const exe = path.join(dir, 'm');
  fs.writeFileSync(file, `say min(7, 9);\n`);
  const b = cli(['build', file, '--backend', 'c', '--runtime', 'minimal', '-o', exe]);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(spawnSync(exe, [], { encoding: 'utf8' }).stdout.trim(), '7');
});
