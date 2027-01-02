// Krypton Stage 3 — deterministic destruction.
// Owning values (strings and structs/arrays transitively containing
// them) are destroyed exactly once: at scope exit, on overwrite, on
// transfer to a callee/caller/container, or by an explicit drop().
// The interpreter's drop counter is the observable evidence; the
// native backends must emit the matching frees (ASan-verified where
// the toolchain allows).
//
// Semantics note: consumption is static. A value consumed on one
// branch but not another is destroyed on the consuming path and
// leaks on the other (no runtime drop flags yet) — programs that
// need guaranteed destruction consume on every path. The counter
// tests below lock in exactly this model in every engine.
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
function stats(src) { return kr.interpretWithStats(parse(src)); }
function checkError(src) {
  try { kr.checkProgram(parse(src)); } catch (e) { return e; }
  assert.fail(`expected a compile-time rejection for:\n${src}`);
}
function countKirDrops(mod) {
  let n = 0;
  for (const fn of mod.functions) for (const b of fn.blocks) for (const i of b.instrs) if (i.op === 'drop') n++;
  return n;
}
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');
const HAS_CLANG = hasTool('clang');
function hasAsan() {
  if (!HAS_CC) return false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-destr-asan-'));
  const cFile = path.join(dir, 'probe.c');
  fs.writeFileSync(cFile, 'int main(void){return 0;}\n');
  const b = spawnSync('cc', ['-fsanitize=address', '-o', path.join(dir, 'probe'), cFile], { encoding: 'utf8' });
  return b.status === 0;
}
const HAS_ASAN = hasAsan();

function buildC(src, asan) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-destr-c-'));
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(src)));
  const flags = ['-O2', '-fwrapv', '-Wall', ...(asan ? ['-fsanitize=address'] : []), '-o', exe, cFile, RUNTIME_C, '-lm', '-pthread'];
  const b = spawnSync('cc', flags, { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  return exe;
}
function runExe(exe) {
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout };
}

// ---- interpreter: exact destruction counts ----

test('destruction: interpreter counts (scope, overwrite, +=, explicit, return)', () => {
  assert.deepEqual(stats(`let s: string = "a" + "b"; say s;`), { output: ['ab'], drops: 1 });
  assert.deepEqual(stats(`let s: string = "a" + "b"; s = "c" + "d"; say s;`), { output: ['cd'], drops: 2 });
  assert.deepEqual(stats(`let s: string = "a"; s += "b"; say s;`), { output: ['ab'], drops: 2 });
  assert.deepEqual(stats(`let s: string = "a" + "b"; drop(s); say "done";`), { output: ['done'], drops: 1 });
  assert.deepEqual(stats(`let s: string = "a" + "b"; s = s; say s;`), { output: ['ab'], drops: 1 });
  // early return destroys the non-returned local; the returned value
  // is destroyed by the caller (here: discarded after say — temps
  // produced by expressions are not counted, only owned variables).
  assert.deepEqual(stats(`
fn f() -> string {
  let s: string = "a" + "b";
  let u: string = "p" + "q";
  if true { return s; }
  return u;
}
say f();
`), { output: ['ab'], drops: 1 });
});

test('destruction: interpreter counts (transfer, params, loops, containers)', () => {
  // transfer into a callee parameter: destroyed by the callee frame.
  assert.deepEqual(stats(`
fn take(s: string) -> i64 { return len(s); }
let s: string = "a" + "b";
say take(s);
`), { output: ['2'], drops: 1 });
  // a fresh temporary passed to a parameter is destroyed by the callee.
  assert.equal(stats(`fn f(s: string) -> i64 { return len(s); } say f("a" + "b");`).drops, 1);
  // loop bodies destroy their per-iteration locals every iteration.
  assert.equal(stats(`
let n: i64 = 0;
while n < 3 { let s: string = "a" + "b"; n = n + 1; }
say n;
`).drops, 3);
  // arrays/structs destroy transitively.
  assert.equal(stats(`let a: [string; 2] = ["a" + "b", "c" + "d"]; say a[0];`).drops, 2);
  assert.equal(stats(`
struct Inner { t: string }
struct Outer { i: Inner }
let o = Outer { i: Inner { t: "a" + "b" } };
say o.i.t;
`).drops, 1);
  // The counter is provenance-blind: destroying a variable holding a
  // literal counts 1 (natively the free is a no-op — literals carry
  // owned=0 — but the variable's destruction still happens exactly once).
  assert.equal(stats(`let s: string = "lit"; say s;`).drops, 1);
});

test('destruction: interpreter counts (branch merges destroy on every path)', () => {
  // consumed on both branches -> destroyed on both executions.
  assert.equal(stats(`
fn f(c: bool) -> i64 {
  let s: string = "a" + "b";
  if c { drop(s); } else { drop(s); }
  return 7;
}
say f(true);
say f(false);
`).drops, 2);
  // consumed only on the taken branch: destroyed there, and
  // destroyed at the merge on the other path (Stage 6a runtime
  // drop flags / dynamic merge — exactly once on every path).
  assert.equal(stats(`
fn f(c: bool) -> i64 {
  let s: string = "a" + "b";
  if c { drop(s); }
  return 1;
}
say f(true);
`).drops, 1);
  assert.equal(stats(`
fn f(c: bool) -> i64 {
  let s: string = "a" + "b";
  if c { drop(s); }
  return 1;
}
say f(false);
`).drops, 1);
  // returning a variable on one path destroys the other locals there;
  // the fallthrough path destroys the returned variable's sibling.
  assert.deepEqual(stats(`
fn f(c: bool) -> string {
  let s: string = "a" + "b";
  if c { return s; }
  return "z";
}
say f(true);
say f(false);
`), { output: ['ab', 'z'], drops: 1 });
});

// ---- checker rejections ----

test('destruction: checker rejects use-after-drop/move and bad drop() args', () => {
  assert.equal(checkError(`let s: string = "a" + "b"; drop(s); say s;`).code, 'KRY4001');
  assert.equal(checkError(`let s: string = "a" + "b"; drop(s); drop(s);`).code, 'KRY4001');
  assert.equal(checkError(`
fn t(s: string) -> i64 { return len(s); }
let s: string = "a" + "b";
say t(s);
say s;
`).code, 'KRY4001');
  // drop() requires an owning value; Copy values/references/void own nothing.
  assert.equal(checkError(`let n: i64 = 3; drop(n);`).code, 'KRY4015');
  assert.equal(checkError(`let b: bool = true; drop(b);`).code, 'KRY4015');
  assert.equal(checkError(`let x: i64 = 1; let r = &x; drop(r);`).code, 'KRY4015');
  assert.equal(checkError(`fn v() { } drop(v());`).code, 'KRY4015');
  assert.equal(checkError(`enum E { A, B } let e: E = E.A; drop(e);`).code, 'KRY4015');
  assert.equal(checkError(`struct P { x: i64 } let p = P { x: 1 }; drop(p);`).code, 'KRY4015');
  // ...while owning values drop fine.
  kr.checkProgram(parse(`let s: string = "a" + "b"; drop(s);`));
  kr.checkProgram(parse(`struct P { s: string } let p = P { s: "x" }; drop(p);`));
});

// ---- KIR dialect ----

test('destruction: KIR emits drops and verifies exactly-once (pre/post optimisation)', () => {
  const cases = [
    `let s: string = "a" + "b"; say s;`,
    `let s: string = "a" + "b"; s = "c" + "d"; say s;`,
    `let s: string = "a" + "b"; drop(s); say "done";`,
    `
fn f(c: bool) -> string {
  let s: string = "a" + "b";
  if c { return s; }
  return "z";
}
say f(true);
say f(false);
`,
    `
enum E { A, B }
fn f(e: E) -> string {
  let s: string = "a" + "b";
  match e {
    E.A => { return s; }
    E.B => { return "z"; }
    _ => { return "w"; }
  }
}
say f(E.A);
`,
    `
let n: i64 = 0;
while n < 3 { let s: string = "a" + "b"; n = n + 1; }
say n;
`,
  ];
  for (const src of cases) {
    const mod = kr.lowerToKir(parse(src));
    assert.equal(kr.verifyKir(mod).ok, true, kr.verifyKir(mod).errors?.join('; '));
    const opt = kr.optimizeKir(mod, 'release');
    assert.equal(kr.verifyKir(opt).ok, true, kr.verifyKir(opt).errors?.join('; '));
    assert.ok(countKirDrops(mod) >= 1, 'expected at least one drop instruction');
  }
});

test('destruction: KIR verifier rejects a duplicated drop', () => {
  const mod = kr.lowerToKir(parse(`let s: string = "a" + "b"; say s;`));
  const mutated = structuredClone(mod);
  let inserted = false;
  for (const fn of mutated.functions) {
    for (const b of fn.blocks) {
      const idx = b.instrs.findIndex((i) => i.op === 'drop');
      if (idx >= 0) { b.instrs.splice(idx, 0, structuredClone(b.instrs[idx])); inserted = true; break; }
    }
    if (inserted) break;
  }
  assert.ok(inserted, 'probe module must contain a drop to duplicate');
  assert.equal(kr.verifyKir(mutated).ok, false);
});

// ---- C backend: generated frees agree with the interpreter ----

const C_PROGRAMS = {
  scopeAndOverwrite: `let s: string = "a" + "b"; s = "c" + "d"; say s;`,
  earlyReturn: `
fn f() -> string {
  let s: string = "a" + "b";
  let u: string = "p" + "q";
  if true { return s; }
  return u;
}
say f();
say f();
`,
  branchMove: `
fn f(c: bool) -> string {
  let s: string = "a" + "b";
  if c { return s; }
  return "z";
}
say f(true);
say f(false);
`,
  sayTemps: `let s: string = "héllo"; say s[1]; say slice(s, 1, 3); say s;`,
  nestedStruct: `
struct Inner { t: string }
struct Outer { i: Inner, tags: [string; 2] }
let o = Outer { i: Inner { t: "a" + "b" }, tags: ["t1", "t2" + "t3"] };
o.i.t = "z" + "w";
say o.i.t;
say o.tags[1];
drop(o);
`,
  loop: `
let n: i64 = 0;
let total: i64 = 0;
while n < 3 {
  let s: string = "a" + "b";
  total += len(s);
  n = n + 1;
}
say total;
`,
};

test('destruction: C backend emits owned-string frees', () => {
  const c = kr.emitC(parse(C_PROGRAMS.nestedStruct));
  assert.match(c, /typedef struct \{ const char \*ptr; size_t len; int owned; \} kr_string;/);
  assert.match(c, /kr_drop_string\(/);
  assert.match(c, /kr_drop_Outer\(/);
  assert.match(kr.emitC(parse(C_PROGRAMS.sayTemps)), /kr_drop_string\(&\(v\d+\)\)/); // Stage 5: KIR temps
});

test('destruction: C output matches the interpreter (ASan-clean where available)', { skip: !HAS_CC }, () => {
  for (const [name, src] of Object.entries(C_PROGRAMS)) {
    const exe = buildC(src, HAS_ASAN);
    const r = runExe(exe);
    const expected = stats(src).output.join('\n') + '\n';
    assert.equal(r.status, 0, `${name}: native run failed (ASan leak or crash)`);
    assert.equal(r.stdout, expected, `${name}: C output differs from interpreter`);
  }
});

// ---- LLVM backend: drop helpers in the IR (native run is CI-gated) ----

test('destruction: LLVM emits kr_drop helpers and owned flags', () => {
  const ir = kr.emitLLVM(parse(C_PROGRAMS.nestedStruct));
  assert.match(ir, /%kr_string = type \{ ptr, i64, i1 \}/);
  assert.match(ir, /define void @kr_drop_string\(ptr %s\)/);
  assert.match(ir, /define void @kr_drop_Outer\(ptr %v\)/);
  assert.match(ir, /define void @kr_drop_Inner\(ptr %v\)/);
  assert.match(ir, /@\.kstr\d+ = private unnamed_addr constant/); assert.match(ir, /\.s1 = insertvalue %kr_string zeroinitializer, ptr %v\d+\.s0, 0/); // Stage 5: literal owned=0 via zeroinitializer
  assert.match(ir, /i1 true, 2/); // concatenation: owned
});

test('destruction: LLVM native output matches the interpreter', { skip: !HAS_CLANG }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-destr-ll-'));
  const llFile = path.join(dir, 'prog.ll');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(llFile, kr.emitLLVM(parse(C_PROGRAMS.branchMove)));
  const b = spawnSync('clang', ['-O2', '-o', exe, llFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = runExe(exe);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, stats(C_PROGRAMS.branchMove).output.join('\n') + '\n');
});
