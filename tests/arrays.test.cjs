const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kr = require('../dist/index.js');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME_C = path.join(ROOT, 'runtime', 'krypton_runtime.c');
const CLI = path.join(ROOT, 'dist', 'cli.js');

function parse(src) { return new kr.Parser(kr.tokenize(src)).parse(); }
function run(src) { return kr.interpret(parse(src)).join('\n'); }
function checkError(src, options) {
  try {
    kr.checkProgram(parse(src), options);
  } catch (e) {
    return e;
  }
  assert.fail(`expected a compile-time rejection for:\n${src}`);
}
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');
const HAS_CLANG = hasTool('clang');

function tmpdir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function compileAndRunC(src) {
  const dir = tmpdir('krypton-arr-c-');
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(src)));
  const b = spawnSync('cc', ['-O2', '-fwrapv', '-Wall', '-o', exe, cFile, RUNTIME_C, '-lm', '-pthread'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function compileAndRunLLVM(src) {
  const dir = tmpdir('krypton-arr-llvm-');
  const llFile = path.join(dir, 'prog.ll');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(llFile, kr.emitLLVM(parse(src)));
  const b = spawnSync('clang', ['-O2', '-o', exe, llFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

/** Interpreter output must equal the given expectation, and so must native C (and LLVM when clang exists). */
function assertAllEngines(src, expected) {
  assert.equal(run(src), expected, 'interpreter');
  if (HAS_CC) assert.equal(compileAndRunC(src), expected, 'C backend');
  if (HAS_CLANG) assert.equal(compileAndRunLLVM(src), expected, 'LLVM backend');
}

const BASIC = `
const nums: [i64; 4] = [10, 20, 30, 40];
let grid: [[i64; 2]; 2] = [[1, 2], [3, 4]];
say nums[0] + nums[1] + nums[2] + nums[3];
say len(nums);
say grid[1][0] + grid[0][1];
let m = [5, 6, 7];
m[1] = 60;
say m[0] + m[1] + m[2];
`;

const PARAMS_RETURNS = `
fn sum_all(xs: [i64; 3]) -> i64 {
  return xs[0] + xs[1] + xs[2];
}
fn make() -> [i64; 2] {
  return [7, 8];
}
let m = [5, 6, 7];
say sum_all([100, 200, 300]);
say sum_all(m);
let r = make();
say r[0] + r[1];
say make()[1];
`;

const STRUCT_FIELD = `
struct Pair {
  vals: [i64; 3],
  tag: string
}
fn bump(p: &mut Pair) -> void {
  p.vals[0] = p.vals[0] + 1;
}
let q = Pair { vals: [10, 20, 30], tag: "q" };
bump(&mut q);
say q.vals[0] + q.vals[1] + q.vals[2];
q.vals[2] = 99;
say q.vals[2];
say q.tag;
`;

const LOOP_AND_COPY = `
let a = [1, 2, 3, 4, 5];
let i: i64 = 0;
let total: i64 = 0;
while i < len(a) {
  total += a[i];
  i += 1;
}
say total;
let b = a;
b[0] = 100;
say a[0];
say b[0];
`;

const ELEM_REF = `
fn inc(x: &mut i64) -> void {
  *x += 1;
}
let a = [10, 20, 30];
inc(&mut a[1]);
say a[0] + a[1] + a[2];
let r = &a[2];
say *r;
`;

const SCALAR_ELEMS = `
let words = ["hi", "there"];
say words[1];
let fs = [1.5, 2.5];
say fs[0] + fs[1];
let flags = [true, false];
say flags[0];
`;

test('arrays: literals, indexing, len, nested arrays, element assignment (all engines)', () => {
  assertAllEngines(BASIC, '100\n4\n5\n72');
});

test('arrays: parameters, returns, call-result indexing (all engines)', () => {
  assertAllEngines(PARAMS_RETURNS, '600\n18\n15\n8');
});

test('arrays: struct fields and &mut struct parameter (all engines)', () => {
  assertAllEngines(STRUCT_FIELD, '61\n99\nq');
});

test('arrays: while-loop accumulation and Copy value semantics (all engines)', () => {
  assertAllEngines(LOOP_AND_COPY, '15\n1\n100');
});

test('arrays: references to elements (all engines)', () => {
  assertAllEngines(ELEM_REF, '61\n30');
});

test('arrays: string, f64 and bool elements (all engines)', () => {
  assertAllEngines(SCALAR_ELEMS, 'there\n4\ntrue');
});

test('arrays: LLVM IR uses array types and a bounds-check abort', () => {
  const ir = kr.emitLLVM(parse(BASIC));
  assert.match(ir, /\[4 x i64\]/);
  assert.match(ir, /getelementptr inbounds \[4 x i64\]/);
  assert.match(ir, /call void @abort\(\)/);
  assert.match(ir, /declare void @abort\(\)/);
});

test('arrays: C code uses a bounds-checked accessor helper', () => {
  const c = kr.emitC(parse(BASIC));
  assert.match(c, /kr_bounds_idx/);
  assert.match(c, /kr_arr_i64_4/);
});

test('arrays: mixed-type literal is rejected (KRY3004)', () => {
  const e = checkError(`let a = [1, "two", 3.0];`);
  assert.equal(e.code, 'KRY3004');
});

test('arrays: indexing a non-array is rejected (KRY3002)', () => {
  const e = checkError(`let a: i64 = 7; say a[0];`);
  assert.equal(e.code, 'KRY3002');
});

test('arrays: non-i64 index is rejected (KRY3004)', () => {
  const e = checkError(`let a = [1, 2, 3]; say a["1"];`);
  assert.equal(e.code, 'KRY3004');
});

test('arrays: literal length mismatch with annotation is rejected (KRY3004)', () => {
  const e = checkError(`let a: [i64; 2] = [1, 2, 3];`);
  assert.equal(e.code, 'KRY3004');
});

test('arrays: zero-length array type is rejected (KRY3031)', () => {
  const e = checkError(`let a: [i64; 0] = [1];`);
  assert.equal(e.code, 'KRY3031');
});

test('arrays: empty literal without annotation is rejected (KRY3031)', () => {
  const e = checkError(`let a = [];`);
  assert.equal(e.code, 'KRY3031');
});

test('arrays: moving a non-Copy element out is rejected (KRY4011)', () => {
  const e = checkError(`
struct Item { v: string }
let items = [Item { v: "a" }, Item { v: "b" }];
let x = items[0];
say x.v;
`);
  assert.equal(e.code, 'KRY4011');
});

test('arrays: copying a Copy element out is allowed', () => {
  const src = `
let xs = [[1, 2], [3, 4]];
let inner = xs[0];
say inner[0] + inner[1];
`;
  assertAllEngines(src, '3');
});

test('arrays: interpreter reports out-of-bounds access (KRY5006)', () => {
  assert.throws(
    () => run(`let a = [1, 2, 3]; let i: i64 = 5; say a[i];`),
    (e) => e.code === 'KRY5006',
  );
  assert.throws(
    () => run(`let a = [1, 2, 3]; say a[0 - 9];`),
    (e) => e.code === 'KRY5006',
  );
});

test('arrays: native C aborts on out-of-bounds access', { skip: !HAS_CC && 'cc not available' }, () => {
  const dir = tmpdir('krypton-arr-oob-');
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(`let a = [1, 2, 3]; let i: i64 = 5; say a[i];`)));
  const b = spawnSync('cc', ['-O2', '-fwrapv', '-o', exe, cFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8', timeout: 15000 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /array index out of bounds/);
});

test('arrays: len() folds to the fixed length and still works for strings', () => {
  assertAllEngines(`
let s: string = "hello";
let a = [1, 2];
say len(s) + len(a);
say len(&a);
`, '7\n2');
});

test('arrays: formatter round-trips array syntax', () => {
  const formatted = kr.formatProgram(parse(BASIC));
  assert.match(formatted, /\[i64; 4\]/);
  assert.match(formatted, /m\[1\] = 60;/);
  assert.equal(run(formatted), '100\n4\n5\n72');
});

test('arrays: example program runs on the interpreter', () => {
  const example = fs.readFileSync(path.join(ROOT, 'examples', 'arrays.kr'), 'utf8');
  const cli = spawnSync('node', [CLI, 'run', path.join(ROOT, 'examples', 'arrays.kr')], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), run(example));
});
