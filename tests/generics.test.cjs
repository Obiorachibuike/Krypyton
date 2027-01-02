// Krypton Stage 4 — generics, Option/Result, refinement-lite,
// and `needs { ... }` capability declarations.
//
// Generics are monomorphized by the checker: generic functions and
// structs are cloned per concrete type argument, and Option<T> /
// Result<T, E> become synthesized structs with constructor
// functions. The clones are ordinary declarations, so every engine
// (interpreter, KIR, C, LLVM) executes the same program shape.
// Refinement-lite bounds (i64[lo,hi]) are checked at compile time
// for literals (KRY4016) and at run time at conversion points
// (interpreter KRY5008; native code aborts like bounds checks).
// Capabilities are enforced transitively: a function's effective
// set is its declared `needs` plus everything its callees use.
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
function checkError(src, options) {
  try { kr.checkProgram(parse(src), options); } catch (e) { return e; }
  assert.fail(`expected a compile-time rejection for:\n${src}`);
}
function runtimeError(src) {
  try { kr.interpret(parse(src)); } catch (e) { return e; }
  assert.fail(`expected a runtime rejection for:\n${src}`);
}
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');
const HAS_CLANG = hasTool('clang');

function buildC(src, asan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-gen-c-'));
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(src)));
  const flags = ['-O2', '-fwrapv', '-Wall', ...(asan && HAS_ASAN ? ['-fsanitize=address'] : []), '-o', exe, cFile, RUNTIME_C, '-lm', '-pthread'];
  const b = spawnSync('cc', flags, { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  return exe;
}
function hasAsan() {
  if (!HAS_CC) return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-gen-asan-'));
  const cFile = path.join(dir, 'probe.c');
  fs.writeFileSync(cFile, 'int main(void){return 0;}\n');
  const b = spawnSync('cc', ['-fsanitize=address', '-o', path.join(dir, 'probe'), cFile], { encoding: 'utf8' });
  return b.status === 0;
}
const HAS_ASAN = hasAsan();

// ---------------------------------------------------------------- interpreter: generics

test('generics: generic function inferred per call site', () => {
  assert.deepEqual(run(`
fn id<T>(x: T) -> T { return x; }
say id(42);
say id("hi");
say id(2.5);
say id(true);
`), ['42', 'hi', '2.5', 'true']);
});

test('generics: explicit type arguments and nested generic calls', () => {
  assert.deepEqual(run(`
fn id<T>(x: T) -> T { return x; }
fn twice<T>(x: T) -> T { return id(x); }
say twice<i64>(7);
say twice("s");
`), ['7', 's']);
});

test('generics: generic struct, explicit and inferred instantiation', () => {
  assert.deepEqual(run(`
struct Pair<T> { first: T, second: T }
let p = Pair<i64> { first: 1, second: 2 };
say p.first + p.second;
let q = Pair { first: "a", second: "b" };
say q.first;
say q.second;
`), ['3', 'a', 'b']);
});

test('generics: generic function over a generic struct', () => {
  assert.deepEqual(run(`
struct Pair<T> { first: T, second: T }
fn fst<T>(p: Pair<T>) -> T { return p.first; }
let p = Pair<i64> { first: 11, second: 22 };
say fst(p);
let q = Pair { first: "a", second: "b" };
say fst(q);
`), ['11', 'a']);
});

test('generics: type argument mismatches are rejected', () => {
  const arity = checkError(`
struct Pair<T> { first: T, second: T }
let p = Pair<i64, string> { first: 1, second: "s" };
`);
  assert.equal(arity.code, 'KRY3004');
  const cannotInfer = checkError(`
fn f<T>(x: i64) -> i64 { return x; }
say f(1);
`);
  assert.equal(cannotInfer.code, 'KRY3004');
});

// ---------------------------------------------------------------- interpreter: Option/Result

test('option: some/none, predicates, unwrapOr, tag field', () => {
  assert.deepEqual(run(`
let o = some(5);
say isSome(o);
say isNone(o);
say unwrapOr(some(7), 9);
let n: Option<i64> = none();
say isNone(n);
say unwrapOr(n, 42);
let m = some(3);
say m.tag;
say m.value;
`), ['true', 'false', '7', 'true', '42', '1', '3']);
});

test('option: Option<string> payloads move and destroy cleanly', () => {
  assert.deepEqual(run(`
let o = some("hi");
say unwrapOr(o, "bye");
let n: Option<string> = none();
say unwrapOr(n, "dflt");
`), ['hi', 'dflt']);
});

test('option: generic helper over Option<T> (deferred none() inference)', () => {
  assert.deepEqual(run(`
fn getOr<T>(o: Option<T>, fallback: T) -> T { return unwrapOr(o, fallback); }
say getOr(some(3), 9);
say getOr(none(), 9);
say getOr(some("x"), "y");
`), ['3', '9', 'x']);
});

test('result: ok/err, predicates, unwrapOr, err field', () => {
  assert.deepEqual(run(`
fn div(a: i64, b: i64) -> Result<i64, string> {
  if b == 0 { return err("div0"); }
  return ok(a / b);
}
let r = div(10, 2);
say isOk(r);
say unwrapOr(r, 0);
let e = div(1, 0);
say isErr(e);
say e.err;
`), ['true', '5', 'true', 'div0']);
});

test('option/result: wrong container use is rejected', () => {
  const e1 = checkError(`say isSome(42);`);
  assert.equal(e1.code, 'KRY3004');
  const e2 = checkError(`
let o = some(1);
say unwrapOr(o, "fallback of wrong type");
`);
  assert.equal(e2.code, 'KRY3004');
});

// ---------------------------------------------------------------- refinements

test('refined: in-range literals and values pass', () => {
  assert.deepEqual(run(`
let v: i64[0, 10] = 5;
say v;
fn clampish(x: i64) -> i64[0, 100] { return x; }
say clampish(50);
struct Meter { reading: i64[-100, 100] }
let m = Meter { reading: -42 };
say m.reading;
`), ['5', '50', '-42']);
});

test('refined: out-of-range literals are compile errors (KRY4016)', () => {
  assert.equal(checkError(`let v: i64[0, 10] = 50;`).code, 'KRY4016');
  assert.equal(checkError(`
fn f() -> i64[0, 10] { return 50; }
say f();
`).code, 'KRY4016');
  assert.equal(checkError(`let v: i64[0, 10] = -1;`).code, 'KRY4016');
});

test('refined: out-of-range runtime values raise KRY5008', () => {
  assert.equal(runtimeError(`
fn clampish(x: i64) -> i64[0, 100] { return x; }
say clampish(500);
`).code, 'KRY5008');
  assert.equal(runtimeError(`
let x: i64 = 50;
let v: i64[0, 10] = x;
say v;
`).code, 'KRY5008');
  assert.equal(runtimeError(`
struct Meter { reading: i64[0, 100] }
let x: i64 = 500;
let m = Meter { reading: x };
say m.reading;
`).code, 'KRY5008');
});

// ---------------------------------------------------------------- capabilities

test('capabilities: needs { } admits pure functions', () => {
  assert.deepEqual(run(`
fn add(a: i64, b: i64) -> i64 needs { } { return a + b; }
say add(20, 22);
`), ['42']);
});

test('capabilities: say requires io (KRY6001), declared io passes', () => {
  const e = checkError(`
fn noisy() needs { } { say "x"; }
noisy();
`);
  assert.equal(e.code, 'KRY6001');
  assert.deepEqual(run(`
fn noisy() needs { io } { say "x"; }
noisy();
`), ['x']);
});

test('capabilities: sha256 requires hash, spawn requires thread', () => {
  const h = checkError(`
fn h(s: string) -> string needs { } { return sha256(s); }
say h("x");
`);
  assert.equal(h.code, 'KRY6001');
  const t = checkError(`
fn worker() needs { io } { say "w"; }
fn spawner() needs { io } { let t = spawn worker(); join(t); }
spawner();
`);
  assert.equal(t.code, 'KRY6001');
  assert.match(t.message, /thread/);
});

test('capabilities: enforcement is transitive through calls and generics', () => {
  const plain = checkError(`
fn noisy() needs { io } { say "x"; }
fn wrapper() needs { } { noisy(); }
wrapper();
`);
  assert.equal(plain.code, 'KRY6001');
  const generic = checkError(`
fn noisy<T>(x: T) -> T needs { io } { say "x"; return x; }
fn wrapper() -> i64 needs { } { return noisy<i64>(3); }
say wrapper();
`);
  assert.equal(generic.code, 'KRY6001');
});

test('capabilities: unknown capability names are KRY6003', () => {
  const e = checkError(`
fn f() needs { bogus } { return; }
`);
  assert.equal(e.code, 'KRY6003');
});

test('capabilities: granted profile restricts effective capabilities (KRY6002)', () => {
  assert.equal(checkError(`say "x";`, { capabilities: [] }).code, 'KRY6002');
  assert.deepEqual(kr.interpret(parse(`say "x";`), { capabilities: ['io'] }), ['x']);
  const e = checkError(`say "x";`, { capabilities: ['hash'] });
  assert.equal(e.code, 'KRY6002');
});

test('capabilities: CLI --capabilities grants/denies', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-gen-cli-'));
  const file = path.join(dir, 'prog.kr');
  fs.writeFileSync(file, 'say "hello";\n');
  const denied = spawnSync('node', [path.join(ROOT, 'dist', 'cli.js'), 'run', file, '--capabilities='], { encoding: 'utf8' });
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr + denied.stdout, /KRY6002/);
  const granted = spawnSync('node', [path.join(ROOT, 'dist', 'cli.js'), 'run', file, '--capabilities', 'io'], { encoding: 'utf8' });
  assert.equal(granted.status, 0, granted.stderr);
  assert.equal(granted.stdout.trim(), 'hello');
});

// ---------------------------------------------------------------- KIR

test('kir: generic/Option program verifies and contains clones/ctors', () => {
  const src = `
fn id<T>(x: T) -> T { return x; }
let o = some(id(5));
if isSome(o) { say unwrapOr(o, 9); }
let r: Result<i64, string> = err("boom");
if isErr(r) { say unwrapOr(r, 3); }
`;
  const mod = kr.lowerToKir(parse(src));
  const verdict = kr.verifyKir(mod);
  assert.deepEqual(verdict.errors, []);
  const names = mod.functions.map((f) => f.name);
  assert.ok(names.includes('__kr_gen_id__i64'), names.join(','));
  assert.ok(names.includes('__kr_some_i64'), names.join(','));
  assert.ok(mod.structs.some((s) => s.name === 'Option__i64'));
  assert.ok(mod.structs.some((s) => s.name === 'Result__i64_string'));
});

// ---------------------------------------------------------------- formatter

test('formatter: prints type parameters and needs clauses (round-trip)', () => {
  const src = 'fn id<T>(x: T) -> T needs { } { return x; }\nstruct Pair<T> { first: T, second: T }\nfn noisy() -> i64 needs { io } { say "x"; return 1; }\n';
  const once = kr.formatProgram(parse(src));
  assert.match(once, /fn id<T>\(x: T\) -> T needs \{ \} \{/);
  assert.match(once, /struct Pair<T> \{ first: T, second: T \}/);
  assert.match(once, /fn noisy\(\) -> i64 needs \{ io \} \{/);
  const twice = kr.formatProgram(parse(once));
  assert.equal(twice, once);
});

// ---------------------------------------------------------------- native C

const NATIVE_SRC = `
fn id<T>(x: T) -> T { return x; }
struct Pair<T> { first: T, second: T }
fn getOr<T>(o: Option<T>, fallback: T) -> T { return unwrapOr(o, fallback); }
fn div(a: i64, b: i64) -> Result<i64, string> {
  if b == 0 { return err("div0"); }
  return ok(a / b);
}
let p = Pair<i64> { first: id(20), second: id(22) };
say p.first + p.second;
say id("hi");
say getOr(some(7), 9);
say getOr(none(), 42);
let r = div(10, 2);
if isOk(r) { say unwrapOr(r, 0); }
let e = div(1, 0);
if isErr(e) { say e.err; }
let s = some("owned");
say unwrapOr(s, "fallback");
let v: i64[0, 10] = 5;
say v;
`;

test('native C: generics + Option/Result + refined match interpreter', { skip: !HAS_CC }, () => {
  const exe = buildC(NATIVE_SRC, false);
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, run(NATIVE_SRC).join('\n') + '\n');
});

test('native C (ASan): Option<string> payloads are freed exactly once', { skip: !HAS_ASAN }, () => {
  const exe = buildC(NATIVE_SRC, true);
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, run(NATIVE_SRC).join('\n') + '\n');
});

test('native C: refined range violation aborts with a diagnostic', { skip: !HAS_CC }, () => {
  const exe = buildC(`
fn clampish(x: i64) -> i64[0, 100] { return x; }
say clampish(500);
`, false);
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /outside refined range \[0, 100\]/);
});

// ---------------------------------------------------------------- native LLVM

test('llvm: IR contains clones, synthesized structs, and the range helper', () => {
  const ir = kr.emitLLVM(parse(NATIVE_SRC));
  assert.match(ir, /%struct\.Option__i64 = type/);
  assert.match(ir, /%struct\.Result__i64_string = type/);
  assert.match(ir, /define %struct\.Option__i64 @__kr_some_i64/);
  assert.match(ir, /@__kr_gen_id__i64/);
  assert.match(ir, /define i64 @kr_check_i64_range\(i64 %v, i64 %lo, i64 %hi\)/); // Stage 5: defined in-module, never declared+defined
});

test('native LLVM: generics + Option/Result match interpreter', { skip: !HAS_CLANG }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-gen-ll-'));
  const llFile = path.join(dir, 'prog.ll');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(llFile, kr.emitLLVM(parse(NATIVE_SRC)));
  const b = spawnSync('clang', ['-O2', '-o', exe, llFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, run(NATIVE_SRC).join('\n') + '\n');
});
