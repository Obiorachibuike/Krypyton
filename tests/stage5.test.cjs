// Krypton Stage 5 — backends consume KIR.
//
// emitC and emitLLVM now generate from verified KIR (src/kirC.ts,
// src/kirLLVM.ts) instead of walking the AST. These tests pin the
// Stage 5 contract: refinement checks are carried in KIR as
// `checkrange` builtins (Stage 4 canonicalized refined types to
// i64 and left checks to the backends), both emitters run the
// verified module, LLVM still rejects concurrency with KRY3102,
// and native C output from KIR matches the interpreter.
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

test('stage5: KIR carries checkrange conversions for refined types', () => {
  const mod = kr.lowerToKir(parse(`
fn clampish(x: i64) -> i64[0, 100] { return x; }
let v: i64[0, 10] = 5;
say v;
say clampish(50);
`));
  assert.deepEqual(kr.verifyKir(mod).errors, []);
  const text = kr.printKir(mod);
  assert.match(text, /builtin checkrange/);
  assert.match(text, /<0,10>| 0,10/);
  // every checkrange has well-formed bounds ("lo,hi")
  for (const fn of mod.functions) {
    for (const b of fn.blocks) {
      for (const i of b.instrs) {
        if (i.op === 'builtin' && i.name === 'checkrange') {
          assert.match(i.constValue, /^-?\d+,-?\d+$/);
        }
      }
    }
  }
});

test('stage5: C output calls the range helper; LLVM defines and calls it', () => {
  const src = `fn g(x: i64) -> i64[0, 100] { return x; } say g(7);`;
  const c = kr.emitC(parse(src));
  assert.match(c, /kr_check_i64_range\(v\d+, 0LL, 100LL\)/);
  const ir = kr.emitLLVM(parse(src));
  assert.match(ir, /define i64 @kr_check_i64_range\(i64 %v, i64 %lo, i64 %hi\)/);
  assert.match(ir, /call i64 @kr_check_i64_range\(i64 %v\d+, i64 0, i64 100\)/);
  // and the direct KIR entry points agree with emitC/emitLLVM
  const mod = kr.lowerToKir(parse(src));
  assert.equal(kr.emitCFromKir(mod), kr.emitC(parse(src)));
  assert.equal(kr.emitLLVMFromKir(mod), kr.emitLLVM(parse(src)));
});

test('stage5: LLVM string helpers are defined in-module (minimal-profile safe)', () => {
  const ir = kr.emitLLVM(parse(`say "a" + "b" == "ab"; say len("abc"); say slice("hello", 1, 3); say "hello"[1];`));
  for (const helper of ['@kr_str_concat', '@kr_str_chars', '@kr_str_slice', '@kr_str_at', '@kr_str_eq', '@kr_utf8_consumed']) {
    assert.match(ir, new RegExp(`define [^\\n]*${helper}\\(`), helper);
  }
  assert.match(ir, /define void @kr_drop_string\(ptr %s\)/);
});

test('stage5: LLVM still rejects concurrency with KRY3102; C accepts it', () => {
  const src = `
fn w(ch: chan<i64>) { send(ch, 1); }
let ch = chan<i64>();
let t = spawn w(dup(ch));
say recv(ch);
`;
  assert.throws(() => kr.emitLLVM(parse(src)), /KRY3102/);
  const c = kr.emitC(parse(src));
  assert.match(c, /kr_chan_new_i64\(\)/);
  assert.match(c, /kr_spawn_start_0\(kr_pack_0\(/);
});

test('stage5: native C from KIR matches the interpreter (generics + strings + drops)', { skip: !HAS_CC }, () => {
  const src = `
fn id<T>(x: T) -> T { return x; }
struct Box<T> { v: T, label: string }
let b = Box<string> { v: id("payload"), label: "L" };
say b.label;
say b.v;
let s = "a" + id("b");
say slice(s, 0, 1);
drop(s);
let o = some(id(21));
say unwrapOr(o, 0) + 21;
`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-stage5-c-'));
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(src)));
  const b = spawnSync('cc', ['-O2', '-fwrapv', '-Wall', '-o', exe, cFile, RUNTIME_C, '-lm', '-pthread'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, kr.interpret(parse(src)).join('\n') + '\n');
});

test('stage5: native LLVM from KIR matches the interpreter', { skip: !HAS_CLANG }, () => {
  const src = `
fn id<T>(x: T) -> T { return x; }
let s = "a" + id("b");
say s;
say slice(s, 0, 1);
`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-stage5-ll-'));
  const llFile = path.join(dir, 'prog.ll');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(llFile, kr.emitLLVM(parse(src)));
  const b = spawnSync('clang', ['-O2', '-o', exe, llFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, kr.interpret(parse(src)).join('\n') + '\n');
});
