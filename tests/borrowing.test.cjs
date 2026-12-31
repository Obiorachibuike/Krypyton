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
  try {
    check(src);
  } catch (e) {
    return e;
  }
  assert.fail(`expected a compile-time rejection for:\n${src}`);
}
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');

function compileAndRunC(src) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-borrow-c-'));
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(src)));
  const b = spawnSync('cc', ['-O2', '-fwrapv', '-Wall', '-o', exe, cFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

// ---------------------------------------------------------------- accepts

test('borrow: &mut parameter writes through to the caller variable', () => {
  const out = run(`
fn bump(p: &mut i64) -> void { *p += 1; }
let counter: i64 = 41;
bump(&mut counter);
say counter;`);
  assert.deepEqual(out, ['42']);
});

test('borrow: shared borrow reads via dereference and passes to len', () => {
  const out = run(`
let label: string = "hello";
say len(&label);
let n: i64 = 9;
let r: &i64 = &n;
say *r;`);
  assert.deepEqual(out, ['5', '9']);
});

test('borrow: borrowing a field place, then mutating through &mut', () => {
  const out = run(`
fn set_y(pt: &mut Point, v: i64) -> void { pt.y = v; }
struct Point { x: i64, y: i64 }
let p: Point = Point { x: 3, y: 4 };
set_y(&mut p, 40);
say p.y;`);
  assert.deepEqual(out, ['40']);
});

test('borrow: two shared borrows may coexist', () => {
  check(`
let x: i64 = 1;
let a: &i64 = &x;
let b: &i64 = &x;
say *a + *b;`);
});

test('borrow: non-lexical lifetimes — borrow ends at last use, then mutation is allowed', () => {
  const out = run(`
fn bump(p: &mut i64) -> void { *p += 1; }
let x: i64 = 1;
let r: &i64 = &x;
say *r;
bump(&mut x);
say x;`);
  assert.deepEqual(out, ['1', '2']);
});

test('borrow: reassigning a reference variable to another borrow', () => {
  const src = `
let a: i64 = 1;
let b: i64 = 2;
let r: &i64 = &a;
say *r;
r = &b;
say *r;`;
  assert.deepEqual(run(src), ['1', '2']);
});

test('borrow: rebinding a reference variable matches natively (C backend)', { skip: !HAS_CC }, () => {
  const out = compileAndRunC(`
let a: i64 = 1;
let b: i64 = 2;
let r: &i64 = &a;
say *r;
r = &b;
say *r;`);
  assert.equal(out, '1\n2');
});

test('enums: match with wildcard arm matches natively (C backend)', { skip: !HAS_CC }, () => {
  const out = compileAndRunC(`
enum Dir { North, South, East, West }
let d: Dir = Dir.West;
match d {
  Dir.North => { say "North"; }
  Dir.South => { say "South"; }
  Dir.East => { say "East"; }
  Dir._ => { say "other"; }
}`);
  assert.equal(out, 'other');
});

test('copy: i64 assignment copies; both variables stay usable', () => {
  const out = run(`
let a: i64 = 5;
let b: i64 = a;
say a + b;`);
  assert.deepEqual(out, ['10']);
});

test('copy: struct of Copy fields copies on assignment', () => {
  const out = run(`
struct Point { x: i64, y: i64 }
let p: Point = Point { x: 1, y: 2 };
let q: Point = p;
q.x = 9;
say p.x;
say q.x;`);
  assert.deepEqual(out, ['1', '9']);
});

test('structs: literal construction, field read/compound-assign, field in expression', () => {
  const out = run(`
struct Point { x: i64, y: i64 }
let p: Point = Point { x: 3, y: 4 };
p.x += 10;
say p.x + p.y;`);
  assert.deepEqual(out, ['17']);
});

test('enums: match over all variants; wildcard arm covers the rest', () => {
  const out = run(`
enum Dir { North, South, East, West }
let d: Dir = Dir.East;
match d {
  Dir.North => { say "North"; }
  Dir.South => { say "South"; }
  Dir.East => { say "East"; }
  Dir._ => { say "other"; }
}
say d;`);
  assert.deepEqual(out, ['East', 'East']);
});

test('borrowing example: interpreter output matches the shipped example', () => {
  const src = fs.readFileSync(path.join(ROOT, 'examples', 'borrowing.kr'), 'utf8');
  assert.deepEqual(run(src), ['42', '13', '40', 'East', '5']);
});

// ---------------------------------------------------------------- rejects

test('reject KRY4003: mutable borrow while a shared borrow is still live', () => {
  const e = checkError(`
let x: i64 = 1;
let s: &i64 = &x;
let m: &mut i64 = &mut x;
say *s + *m;`);
  assert.equal(e.code, 'KRY4003');
});

test('reject KRY4002: shared borrow while a mutable borrow is live', () => {
  const e = checkError(`
let x: i64 = 1;
let m: &mut i64 = &mut x;
let s: &i64 = &x;
say *m + *s;`);
  assert.equal(e.code, 'KRY4002');
});

test('reject KRY4005: assignment while borrowed', () => {
  const e = checkError(`
let x: i64 = 1;
let r: &i64 = &x;
x = 2;
say *r;`);
  assert.equal(e.code, 'KRY4005');
});

test('reject KRY4006: reading a variable while it is mutably borrowed', () => {
  const e = checkError(`
let x: i64 = 1;
let m: &mut i64 = &mut x;
say x + *m;`);
  assert.equal(e.code, 'KRY4006');
});

test('reject KRY4007: writing through a shared reference', () => {
  const e = checkError(`
let x: i64 = 1;
let r: &i64 = &x;
*r = 2;`);
  assert.equal(e.code, 'KRY4007');
});

test('reject KRY4008: using a mutable reference after it was moved', () => {
  const e = checkError(`
fn sink(p: &mut i64) -> void { *p += 1; }
let x: i64 = 1;
let m: &mut i64 = &mut x;
sink(m);
*m += 1;`);
  assert.equal(e.code, 'KRY4008');
});

test('reject KRY4009: mutable borrow of a const variable', () => {
  const e = checkError(`
const x: i64 = 1;
let m: &mut i64 = &mut x;
say *m;`);
  assert.equal(e.code, 'KRY4009');
});

test('reject KRY4010: returning a reference to a local (dangling reference)', () => {
  const e = checkError(`
fn bad() -> &i64 {
  let x: i64 = 1;
  return &x;
}
say 0;`);
  assert.equal(e.code, 'KRY4010');
});

test('reject KRY4011: moving a field out of a struct value', () => {
  const e = checkError(`
struct Wrap { inner: string }
let w: Wrap = Wrap { inner: "x" };
let s: string = w.inner;
say s;`);
  assert.equal(e.code, 'KRY4011');
});

test('reject KRY4001: use of a mutable reference value after move into a call (string param by value)', () => {
  // &mut is move-only; a string variable is moved by a by-value call.
  const e = checkError(`
fn take(s: string) -> void { say s; }
let label: string = "hi";
take(label);
say label;`);
  assert.equal(e.code, 'KRY4001');
});

test('reject: non-exhaustive match without a wildcard', () => {
  const e = checkError(`
enum Dir { North, South, East, West }
let d: Dir = Dir.North;
match d {
  Dir.North => { say "N"; }
  Dir.South => { say "S"; }
}`);
  assert.match(e.message, /exhaustive|missing|Dir\.East/i);
});

test('reject KRY3009: assignment to a const variable', () => {
  const e = checkError(`
const x: i64 = 1;
x = 2;`);
  assert.equal(e.code, 'KRY3009');
});

test('reject KRY3009: rebinding a const reference variable', () => {
  const e = checkError(`
const a: i64 = 1;
const b: i64 = 2;
const r: &i64 = &a;
r = &b;
say *r;`);
  assert.equal(e.code, 'KRY3009');
});

test('reject: struct literal missing a field', () => {
  const e = checkError(`
struct Point { x: i64, y: i64 }
let p: Point = Point { x: 1 };`);
  assert.match(e.message, /y|field/i);
});

test('reject: unknown enum variant in match scrutinee construction', () => {
  const e = checkError(`
enum Dir { North, South }
let d: Dir = Dir.Diagonal;`);
  assert.match(e.message, /Diagonal|variant/i);
});

// ---------------------------------------------------------------- native parity

test('native C: borrowing/struct/enum program matches interpreter output', { skip: !HAS_CC }, () => {
  const src = fs.readFileSync(path.join(ROOT, 'examples', 'borrowing.kr'), 'utf8');
  const out = compileAndRunC(src);
  assert.equal(out, '42\n13\n40\nEast\n5');
});

test('LLVM IR: borrows and field access lower to getelementptr places', () => {
  const ir = kr.emitLLVM(parse(`
struct Point { x: i64, y: i64 }
fn get_x(pt: &Point) -> i64 { return pt.x; }
let p: Point = Point { x: 3, y: 4 };
say get_x(&p);`));
  assert.match(ir, /getelementptr/);
  assert.match(ir, /%struct\.Point = type \{ i64, i64 \}/);
});
