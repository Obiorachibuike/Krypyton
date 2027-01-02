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
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');
const HAS_CLANG = hasTool('clang');

test('LLVM: mixed int/float arithmetic emits a real sitofp instruction', () => {
  const ir = kr.emitLLVM(parse(`say 1 + 2.5; say 7.0 / 2;`));
  assert.match(ir, /%v\d+ = sitofp i64 %v\d+ to double/); // Stage 5: KIR cast on SSA temp
  assert.match(ir, /fdiv double %v\d+, %v\d+/); // Stage 5: SSA operands (no type on 2nd operand)
  assert.doesNotMatch(ir, /fadd double [^\n]*sitofp/);
});

test('LLVM: user strings print via fwrite with explicit length, never as the printf format', () => {
  const ir = kr.emitLLVM(parse(`say "%s %d %%n";`));
  assert.match(ir, /@\.kstr0 = private unnamed_addr constant \[10 x i8\] c\"%s %d %%n\\00\"/); // Stage 5: KIR string const global
  assert.match(ir, /call i64 @fwrite\(ptr %t\d+, i64 1, i64 %t\d+, ptr %t\d+\)/);
  assert.doesNotMatch(ir, /@printf\(ptr @\.fmt\.str, ptr @\.kstr0\)/);
});

test('LLVM: booleans print via select between "true" and "false"', () => {
  const ir = kr.emitLLVM(parse(`say 1 < 2;`));
  assert.match(ir, /select i1 %v\d+, ptr @\.str\.true, ptr @\.str\.false/);
});

test('LLVM: functions, loops and short-circuit phi nodes are emitted', () => {
  const ir = kr.emitLLVM(parse(`
fn fib(n: i64) -> i64 { if n < 2 { return n; } return fib(n - 1) + fib(n - 2); }
let i: i64 = 0;
while i < 3 && fib(i) >= 0 { i += 1; }
say i;`));
  assert.match(ir, /define i64 @fib\(i64 %v0\)/); // Stage 5: KIR SSA params
  assert.match(ir, /br i1 %v\d+, label %L_/); // Stage 5: short-circuit via KIR branches
  assert.match(ir, /br label %L_b\d+/); // Stage 5: KIR block labels
});

test('LLVM: string equality compares length and bytes with memcmp (length-aware)', () => {
  const ir = kr.emitLLVM(parse(`say "a" == "b";`));
  assert.match(ir, /define i1 @kr_str_eq/); assert.match(ir, /call i32 @memcmp/); // Stage 5: length-aware eq helper
  assert.doesNotMatch(ir, /@strcmp\(/);
});

test('C backend: generated source is self-contained C11 with runtime declarations', () => {
  const c = kr.emitC(parse(`fn f(x: i64) -> i64 { return x + 1; } say f(1); say sha256("abc");`));
  assert.match(c, /#include <stdio\.h>/);
  assert.match(c, /kr_sha256_hex/);
  assert.match(c, /long long kr_fn_f\(long long v0\)/); // Stage 5: KIR SSA params
  assert.match(c, /int main\(void\)/);
});

test('Cranelift backend honestly reports unavailable (KRY9001)', () => {
  assert.throws(
    () => kr.createBackend('cranelift').emit(parse(`say 1;`), { runtime: 'minimal', optimization: 'debug' }),
    /KRY9001.*not available yet/,
  );
});

// Shared conformance corpus: the interpreter and every native backend
// that is available in this environment must produce identical output.
const CORPUS = [
  `say "hello"; say 6 * 7; say true;`,
  `fn fib(n: i64) -> i64 { if n < 2 { return n; } return fib(n - 1) + fib(n - 2); } say fib(12);`,
  `let i: i64 = 0; let t: i64 = 0; while i <= 100 { t += i; i += 1; } say t;`,
  `say sha256("abc"); say len("Krypton"); say abs(-9); say min(4, 2); say max(4, 2);`,
  `say 7 / 2; say 7.0 / 2; say 1 + 2.5; say i64(9.7); say f64(9);`,
  `say "%s %d prints literally"; say "a" == "a"; say "a" == "b";`,
  `fn side() -> bool { say "side"; return true; } say false && side(); say true || side();`,
  `let x: i64 = 1; { let x: i64 = 2; say x; } say x;`,
];

test('C backend conformance: native executables match the interpreter', { skip: !HAS_CC && 'cc not available' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-c-'));
  CORPUS.forEach((src, idx) => {
    const program = parse(src);
    const expected = kr.interpret(program);
    const cFile = path.join(dir, `c${idx}.c`);
    const exe = path.join(dir, `c${idx}`);
    fs.writeFileSync(cFile, kr.emitC(program));
    const build = spawnSync('cc', ['-O2', '-fwrapv', '-o', exe, cFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
    assert.equal(build.status, 0, `cc failed for case ${idx}: ${build.stderr}`);
    const run = spawnSync(exe, [], { encoding: 'utf8' });
    assert.equal(run.status, 0, `native run failed for case ${idx}: ${run.stderr}`);
    assert.deepEqual(run.stdout.trim().split('\n').filter(Boolean), expected, `case ${idx} diverged`);
  });
});

test('LLVM backend conformance: clang-built executables match the interpreter', { skip: !HAS_CLANG && 'clang not available' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-llvm-'));
  CORPUS.forEach((src, idx) => {
    const program = parse(src);
    const expected = kr.interpret(program);
    const llFile = path.join(dir, `l${idx}.ll`);
    const exe = path.join(dir, `l${idx}`);
    fs.writeFileSync(llFile, kr.emitLLVM(program));
    const build = spawnSync('clang', ['-O2', '-o', exe, llFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
    assert.equal(build.status, 0, `clang failed for case ${idx}: ${build.stderr}`);
    const run = spawnSync(exe, [], { encoding: 'utf8' });
    assert.equal(run.status, 0, `native run failed for case ${idx}: ${run.stderr}`);
    assert.deepEqual(run.stdout.trim().split('\n').filter(Boolean), expected, `case ${idx} diverged`);
  });
});
