// Krypton Stage 6a — runtime drop flags + release optimisation.
//
// Stage 3 deterministic destruction was compile-time only: a value
// consumed on one control path but owned on another leaked on the
// untaken paths (the static `live` AND-merge skipped the drop).
// Stage 6a gives every droppable slot a runtime ownership flag
// (`<slot>$flag`): set when the slot gains a value, cleared when
// the value is moved out or destroyed; scope-exit, overwrite, and
// pre-`ret` drops are guarded by it, so destruction is exact on
// every path. The interpreter mirrors this dynamically in
// `applyMovedAfter`. The same stage wires `--opt release` into the
// native backends: KIR constant folding / CSE / DCE (re-verified)
// before C/LLVM generation, on top of Clang -O2 at build time.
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
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');
const HAS_CLANG = hasTool('clang');

let tmpSeq = 0;
function tmpFile(suffix) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kr6a-')), `f${tmpSeq++}${suffix}`);
}
function buildAndRunC(src, { opt = 'debug', extra = [] } = {}) {
  const cFile = tmpFile('.c');
  const exe = cFile.slice(0, -2);
  fs.writeFileSync(cFile, kr.emitC(parse(src), 'standard', opt));
  const b = spawnSync('cc', ['-O0', '-fwrapv', '-o', exe, cFile, RUNTIME_C, '-lm', '-pthread', ...extra], { encoding: 'utf8' });
  if (b.status !== 0) return { buildError: b.stderr };
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function buildAndRunLLVM(src, { opt = 'debug' } = {}) {
  const llFile = tmpFile('.ll');
  const exe = llFile.slice(0, -3);
  fs.writeFileSync(llFile, kr.emitLLVM(parse(src), 'standard', opt));
  const b = spawnSync('clang', ['-O0', '-o', exe, llFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  if (b.status !== 0) return { buildError: b.stderr };
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
function stats(src) { return kr.interpretWithStats(parse(src)); }

const COND_CONSUME = (cond) => `
fn consume(s: string) -> void { }
let s: string = "hello" + " world";
if ${cond} { consume(s); }
say("done");
`;

// ---- KIR shape ----

test('stage6a: conditional consumption lowers to flag-guarded drops', () => {
  const mod = kr.lowerToKir(parse(COND_CONSUME('true')));
  assert.deepEqual(kr.verifyKir(mod).errors, []);
  const text = kr.printKir(mod);
  // the droppable slot carries a bool flag slot, initialised at bind
  assert.match(text, /slot s\$\d+\$flag : bool/);
  // the move inside the branch clears the flag
  assert.match(text, /store s\$\d+\$flag/);
  // scope-exit destruction is a guarded drop: condbr on the flag,
  // drop in the taken block (never an unconditional drop of s)
  assert.match(text, /condbr %v\d+, b\d+, b\d+/);
  assert.match(text, /drop %v\d+ : string/);
  // every drop of s is dominated by a flag test on s$flag in its function
  const kirMain = mod.functions.find((f) => f.name === '__kir_main');
  const flagSlots = new Set();
  for (const blk of kirMain.blocks) {
    for (const i of blk.instrs) {
      if (i.op === 'slot' && /\$flag$/.test(i.name ?? '')) flagSlots.add(i.name);
      if (i.op === 'drop') {
        // the dropped value must be loaded from a flagged slot
        const def = kirMain.blocks.flatMap((b) => b.instrs).find((j) => j.result === i.args[0]);
        assert.ok(def && def.op === 'load' && flagSlots.has(`${def.name}$flag`),
          `drop of %v${i.args[0]} is not flag-guarded`);
      }
    }
  }
  assert.ok(flagSlots.size >= 1);
});

// ---- interpreter exact-once semantics ----

test('stage6a: interpreter destroys conditionally consumed values exactly once per path', () => {
  // consumed by the callee on the taken path; destroyed at the
  // merge on the untaken path — one destruction either way.
  assert.equal(stats(COND_CONSUME('true')).drops, 1);
  assert.equal(stats(COND_CONSUME('false')).drops, 1);
  assert.deepEqual(stats(COND_CONSUME('false')).output, ['done']);

  // match: consumed on two arms, owned on the third
  const MATCH = (v) => `
enum E { A, B, C }
fn consume(s: string) -> void { }
let s: string = "a" + "b";
let e: E = E.${v};
match e {
  E.A => { consume(s); }
  E.B => { }
  E.C => { consume(s); }
}
say("done");`;
  for (const v of ['A', 'B', 'C']) assert.equal(stats(MATCH(v)).drops, 1, `arm ${v}`);

  // overwrite after a conditional consume: old value destroyed on
  // both paths, new value destroyed at scope exit
  const OVERWRITE = (c) => `
fn consume(s: string) -> void { }
let s: string = "a" + "b";
let cond: bool = ${c};
if cond { consume(s); }
s = "new" + "val";
say(s);`;
  assert.equal(stats(OVERWRITE('true')).drops, 2);
  assert.equal(stats(OVERWRITE('false')).drops, 2);
  assert.deepEqual(stats(OVERWRITE('true')).output, ['newval']);

  // arrays destroy transitively through the guarded drop
  const ARR = (c) => `
fn consume(a: [string; 2]) -> void { }
let a: [string; 2] = ["a" + "b", "c" + "d"];
let cond: bool = ${c};
if cond { consume(a); }
say("done");`;
  assert.equal(stats(ARR('true')).drops, 2);
  assert.equal(stats(ARR('false')).drops, 2);
});

// ---- native behaviour (no leak crash, no double-free) ----

test('stage6a: native C (debug + release) and LLVM run conditional consumption cleanly', { skip: !HAS_CC && !HAS_CLANG && 'no C compiler or clang' }, () => {
  for (const cond of ['true', 'false']) {
    if (HAS_CC) {
      for (const opt of ['debug', 'release']) {
        const r = buildAndRunC(COND_CONSUME(cond), { opt });
        assert.equal(r.buildError, undefined, `C ${opt} cond=${cond} build: ${r.buildError}`);
        assert.equal(r.status, 0, `C ${opt} cond=${cond} exit`);
        assert.equal(r.stdout, 'done\n');
      }
    }
    if (HAS_CLANG) {
      const r = buildAndRunLLVM(COND_CONSUME(cond), { opt: 'debug' });
      assert.equal(r.buildError, undefined, `LLVM cond=${cond} build: ${r.buildError}`);
      assert.equal(r.status, 0, `LLVM cond=${cond} exit`);
      assert.equal(r.stdout, 'done\n');
    }
  }
});

test('stage6a: ASan/LSan sees no leak on the untaken path and no double-free on the taken path', { skip: !HAS_CC && 'cc not available' }, (t) => {
  for (const cond of ['false', 'true']) {
    const r = buildAndRunC(COND_CONSUME(cond), { extra: ['-fsanitize=address'] });
    if (r.buildError !== undefined) {
      t.skip(`AddressSanitizer unavailable in this environment: ${String(r.buildError).slice(0, 120)}`);
      return;
    }
    assert.equal(r.status, 0, `ASan cond=${cond}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /LeakSanitizer|ERROR: AddressSanitizer/);
    assert.equal(r.stdout, 'done\n');
  }
});

// ---- release optimisation through KIR ----

test('stage6a: release optimisation folds and eliminates dead pure work before codegen', () => {
  const src = `
let unused: i64 = 40 + 2;
say("hi");
`;
  const dbgKir = kr.printKir(kr.lowerToKir(parse(src)));
  assert.match(dbgKir, /binop \+/); // unoptimised KIR keeps the add
  const optimized = kr.optimizeKir(kr.lowerToKir(parse(src)));
  assert.deepEqual(kr.verifyKir(optimized).errors, []); // optimiser output re-verifies
  assert.doesNotMatch(kr.printKir(optimized), /binop \+/); // folded + eliminated

  const cDbg = kr.emitC(parse(src), 'standard', 'debug');
  const cRel = kr.emitC(parse(src), 'standard', 'release');
  assert.ok(cRel.length < cDbg.length, 'release C should be smaller (dead computation removed)');
  const llDbg = kr.emitLLVM(parse(src), 'standard', 'debug');
  const llRel = kr.emitLLVM(parse(src), 'standard', 'release');
  assert.ok(llRel.length < llDbg.length, 'release LLVM IR should be smaller');
  assert.match(llRel, /define /);
});

test('stage6a: release C and LLVM execute identically to debug', { skip: !HAS_CC && 'cc not available' }, () => {
  const src = `
fn fib(n: i64) -> i64 { if n < 2 { return n; } return fib(n - 1) + fib(n - 2); }
let junk: i64 = 20 * 1 + 20 + 2;
say(fib(10));
`;
  for (const opt of ['debug', 'release']) {
    const r = buildAndRunC(src, { opt });
    assert.equal(r.buildError, undefined, `C ${opt}: ${r.buildError}`);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '55\n');
  }
  if (HAS_CLANG) {
    const r = buildAndRunLLVM(src, { opt: 'release' });
    assert.equal(r.buildError, undefined, `LLVM release: ${r.buildError}`);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '55\n');
  }
});

// ---- CLI end-to-end ----

test('stage6a: CLI build --opt release and emit-kir --opt release', { skip: !HAS_CC && 'cc not available' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kr6a-cli-'));
  const srcFile = path.join(dir, 'prog.kr');
  fs.writeFileSync(srcFile, 'let unused: i64 = 40 + 2;\nsay("hi");\n');

  const kirOut = path.join(dir, 'prog.kir');
  let r = spawnSync(process.execPath, [CLI, 'emit-kir', srcFile, '-o', kirOut, '--opt', 'release'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(fs.readFileSync(kirOut, 'utf8'), /binop \+/);

  const exe = path.join(dir, 'prog');
  r = spawnSync(process.execPath, [CLI, 'build', srcFile, '--backend', 'c', '--opt', 'release', '-o', exe],
    { encoding: 'utf8', cwd: ROOT, env: { ...process.env, CC: 'cc' } });
  assert.equal(r.status, 0, r.stderr);
  const run = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, 'hi\n');
});
