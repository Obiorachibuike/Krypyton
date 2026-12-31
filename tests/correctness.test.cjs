const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kr = require('../dist/index.js');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME_C = path.join(ROOT, 'runtime', 'krypton_runtime.c');

function parse(src) { return new kr.Parser(kr.tokenize(src)).parse(); }
function run(src) { return kr.interpret(parse(src)); }
function check(src) { kr.checkProgram(parse(src)); }
function checkError(src) {
  try { check(src); } catch (e) { return e; }
  assert.fail(`expected a compile-time rejection for:\n${src}`);
}
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');

function compileAndRunC(src) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-wrap-c-'));
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(src)));
  const b = spawnSync('cc', ['-O2', '-fwrapv', '-o', exe, cFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const MIN_EXPR = '(-9223372036854775807 - 1)';

// ------------------------------------------------------------ i64 wrapping (all engines define wrap; interpreter now matches)

test('wrap: addition overflow wraps to INT64_MIN in the interpreter', () => {
  assert.deepEqual(run(`say 9223372036854775807 + 1;`), ['-9223372036854775808']);
});

test('wrap: subtraction overflow wraps to INT64_MAX in the interpreter', () => {
  assert.deepEqual(run(`say -9223372036854775807 - 2;`), ['9223372036854775807']);
});

test('wrap: multiplication overflow wraps (2^62 * 4 == 0)', () => {
  assert.deepEqual(run(`say 4611686018427387904 * 4;`), ['0']);
});

test('wrap: unary minus of INT64_MIN stays INT64_MIN', () => {
  assert.deepEqual(run(`let m: i64 = ${MIN_EXPR};\nsay -m;`), ['-9223372036854775808']);
});

test('wrap: abs(INT64_MIN) wraps to INT64_MIN (native behaviour)', () => {
  assert.deepEqual(run(`let m: i64 = ${MIN_EXPR};\nsay abs(m);`), ['-9223372036854775808']);
});

test('wrap: INT64_MIN / -1 wraps in the interpreter (native traps; documented divergence)', () => {
  assert.deepEqual(run(`let m: i64 = ${MIN_EXPR};\nsay m / -1;`), ['-9223372036854775808']);
});

test('wrap: compound assignment wraps too', () => {
  assert.deepEqual(run(`
let x: i64 = 9223372036854775807;
x += 1;
say x;`), ['-9223372036854775808']);
});

test('wrap: native C (cc -fwrapv) matches interpreter wrapping', { skip: !HAS_CC }, () => {
  const src = `
say 9223372036854775807 + 1;
say 4611686018427387904 * 4;
say -9223372036854775807 - 2;
let m: i64 = ${MIN_EXPR};
say -m;
say abs(m);`;
  const expected = run(src).join('\n');
  assert.equal(compileAndRunC(src), expected);
});

// ------------------------------------------------------------ definite-return analysis (path-sensitive)

test('returns: if without else does not definitely return (KRY3012)', () => {
  const e = checkError(`fn f(n: i64) -> i64 { if n > 0 { return 1; } }`);
  assert.equal(e.code, 'KRY3012');
});

test('returns: if/else with both branches returning is accepted', () => {
  assert.deepEqual(run(`
fn f(n: i64) -> i64 { if n > 0 { return 1; } else { return 2; } }
say f(0);`), ['2']);
});

test('returns: return after conditional is accepted', () => {
  assert.deepEqual(run(`
fn f(n: i64) -> i64 { if n > 0 { return 1; } return 2; }
say f(0);`), ['2']);
});

test('returns: while body returning does not definitely return (KRY3012)', () => {
  const e = checkError(`fn f(n: i64) -> i64 { while n > 0 { return 1; } }`);
  assert.equal(e.code, 'KRY3012');
});

test('returns: nested block return counts', () => {
  assert.deepEqual(run(`
fn f() -> i64 { { { return 7; } } }
say f();`), ['7']);
});

test('returns: match with all arms returning is accepted; one falling arm is KRY3012', () => {
  check(`
enum Dir { North, South }
fn f(d: Dir) -> i64 {
  match d {
    Dir.North => { return 1; }
    Dir.South => { return 2; }
  }
}`);
  const e = checkError(`
enum Dir { North, South }
fn f(d: Dir) -> i64 {
  match d {
    Dir.North => { return 1; }
    Dir.South => { say 2; }
  }
}`);
  assert.equal(e.code, 'KRY3012');
});

// ------------------------------------------------------------ embedded NUL in strings (rejected until length-aware strings)

test('nul: \\0 escape is rejected with KRY1003 (no silent native truncation)', () => {
  assert.throws(() => kr.tokenize('say "a\\0b";'), /KRY1003/);
});

test('nul: raw NUL byte inside a string literal is rejected with KRY1003', () => {
  assert.throws(() => kr.tokenize('say "a\0b";'), /KRY1003/);
});

test('nul: ordinary escapes still work', () => {
  assert.deepEqual(run('say "a\\tb";'), ['a\tb']);
});
