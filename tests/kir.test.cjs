// Krypton KIR (v0.5.1 foundation): lowering, independent verification,
// optimization passes, and the codegen gate. The verifier must reject
// malformed IR; the optimizer must preserve validity; emitC/emitLLVM
// must never produce code from unverified IR (KRY0002).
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
function lower(src) { return kr.lowerToKir(parse(src)); }
function clone(m) { return structuredClone(m); }
function mainFn(mod) { return mod.functions.find((f) => f.name === '__kir_main'); }
function allInstrs(mod) {
  const out = [];
  for (const fn of mod.functions) for (const b of fn.blocks) for (const i of b.instrs) out.push({ fn: fn.name, block: b.label, instr: i });
  return out;
}

const RICH = `
struct Point { x: i64, y: i64 }
enum Dir { North, East, South }
fn add(a: i64, b: i64) -> i64 { return a + b; }
fn classify(d: Dir) -> i64 {
  match d {
    Dir.North => { return 1; }
    Dir.East => { return 2; }
    _ => { return 3; }
  }
}
let p = Point { x: 1 + 2 * 3, y: 4 };
let arr: [i64; 3] = [10, 20, 30];
arr[1] = add(p.x, arr[0]);
let s: string = "hé" + "llo";
let i: i64 = 0;
while i < 3 { i += 1; }
if i == 3 && len(s) == 6 { say add(arr[1], i); }
say classify(Dir.East);
say s[1];
say slice(s, 1);
`;

test('kir: rich program lowers and verifies', () => {
  const mod = lower(RICH);
  const verdict = kr.verifyKir(mod);
  assert.deepEqual(verdict.errors, []);
  assert.equal(verdict.ok, true);
  const ops = new Set(allInstrs(mod).map(({ instr }) => instr.op));
  for (const op of ['const', 'binop', 'call', 'slot', 'load', 'store', 'addr', 'loadptr', 'structlit', 'arraylit', 'enumtag', 'print', 'condbr', 'br', 'ret']) {
    assert.ok(ops.has(op), `expected op ${op} in lowered KIR`);
  }
});

test('kir: every example lowers and verifies', () => {
  const dir = path.join(ROOT, 'examples');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.kr'));
  assert.ok(files.length >= 4, 'expected the example corpus to be present');
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const verdict = kr.verifyKir(lower(src));
    assert.equal(verdict.ok, true, `${f}: ${verdict.errors.join('; ')}`);
  }
});

test('kir: lowering includes source locations on instructions', () => {
  const mod = lower('let x: i64 = 41;\nsay x + 1;');
  const withLoc = allInstrs(mod).filter(({ instr }) => instr.loc && instr.loc.line >= 1);
  assert.ok(withLoc.length >= 3);
  assert.ok(withLoc.some(({ instr }) => instr.loc.line === 2));
});

test('kir: verifier rejects use of an undefined value', () => {
  const mod = clone(lower(`let x: i64 = 1; say x;`));
  const bin = allInstrs(mod).find(({ instr }) => instr.op === 'load');
  bin.instr.args = [9999];
  const verdict = kr.verifyKir(mod);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /undefined value %v9999/);
});

test('kir: verifier rejects a result type mismatch', () => {
  const mod = clone(lower(`let x: i64 = 1 + 2; say x;`));
  const bin = allInstrs(mod).find(({ instr }) => instr.op === 'binop');
  bin.instr.resultType = 'string';
  const verdict = kr.verifyKir(mod);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /does not match expected i64/);
});

test('kir: verifier rejects wrong return type (post-lowering corruption)', () => {
  const mod = clone(lower(`fn f() -> i64 { return 1; }`));
  const fn = mod.functions.find((f) => f.name === 'f');
  for (const b of fn.blocks) {
    for (const instr of b.instrs) {
      if (instr.op === 'const') { instr.constType = 'bool'; instr.constValue = 'true'; instr.resultType = 'bool'; }
    }
  }
  const verdict = kr.verifyKir(mod);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /does not match declared i64/);
});

test('kir: verifier rejects duplicate value definitions', () => {
  const mod = clone(lower(`let x: i64 = 1; let y: i64 = 2; say x + y;`));
  const consts = allInstrs(mod).filter(({ instr }) => instr.op === 'const');
  const second = consts[1].instr;
  second.result = consts[0].instr.result;
  const verdict = kr.verifyKir(mod);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /defined twice/);
});

test('kir: verifier rejects branches to unknown blocks and missing terminators', () => {
  const mod = clone(lower(`let i: i64 = 0; while i < 1 { i += 1; } say i;`));
  const br = allInstrs(mod).find(({ instr }) => instr.op === 'br');
  br.instr.targets = ['nope'];
  let verdict = kr.verifyKir(mod);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /unknown block 'nope'/);

  const mod2 = clone(lower(`let i: i64 = 0; while i < 1 { i += 1; } say i;`));
  const main = mainFn(mod2);
  main.blocks[main.blocks.length - 1].instrs.pop(); // drop the ret
  verdict = kr.verifyKir(mod2);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /terminator/);
});

test('kir: verifier rejects call arity and argument type errors', () => {
  const mod = clone(lower(`
fn add(a: i64, b: i64) -> i64 { return a + b; }
say add(1, 2);
`));
  const call = allInstrs(mod).find(({ instr }) => instr.op === 'call');
  call.instr.args.pop();
  let verdict = kr.verifyKir(mod);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /argument\(s\)/);

  const mod2 = clone(lower(`
fn add(a: i64, b: i64) -> i64 { return a + b; }
say add(1, 2);
`));
  const call2 = allInstrs(mod2).find(({ instr }) => instr.op === 'call');
  const boolConst = { op: 'const', result: 777, resultType: 'bool', constType: 'bool', constValue: 'true', args: [], loc: { line: 1, column: 1 } };
  mainFn(mod2).blocks[0].instrs.unshift(boolConst);
  call2.instr.args[1] = 777;
  verdict = kr.verifyKir(mod2);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /expected i64/);
});

test('kir: verifier rejects non-dominated uses', () => {
  const mod = {
    structs: [],
    enums: [],
    functions: [{
      name: 'f',
      params: [],
      returnType: 'void',
      blocks: [
        { label: 'entry', instrs: [
          { op: 'const', result: 1, resultType: 'bool', constType: 'bool', constValue: 'true', args: [], loc: { line: 1, column: 1 } },
          { op: 'condbr', args: [1], targets: ['then', 'merge'], loc: { line: 1, column: 1 } },
        ] },
        { label: 'then', instrs: [
          { op: 'const', result: 2, resultType: 'i64', constType: 'i64', constValue: '5', args: [], loc: { line: 1, column: 1 } },
          { op: 'br', args: [], targets: ['merge'], loc: { line: 1, column: 1 } },
        ] },
        { label: 'merge', instrs: [
          { op: 'print', args: [2], loc: { line: 1, column: 1 } },
          { op: 'ret', args: [], loc: { line: 1, column: 1 } },
        ] },
      ],
    }],
  };
  const verdict = kr.verifyKir(mod);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /not dominated/);
});

test('kir: verifier rejects use-after-move within a block', () => {
  const mod = {
    structs: [],
    enums: [],
    functions: [{
      name: 'f',
      params: [{ name: 's', type: 'string', value: 0 }],
      returnType: 'void',
      blocks: [
        { label: 'entry', instrs: [
          { op: 'slot', args: [], name: 's$0', slotType: 'string', loc: { line: 1, column: 1 } },
          { op: 'store', args: [0], name: 's$0', access: 'write', loc: { line: 1, column: 1 } },
          { op: 'load', result: 1, resultType: 'string', args: [], name: 's$0', access: 'move', loc: { line: 1, column: 1 } },
          { op: 'print', args: [1], loc: { line: 1, column: 1 } },
          { op: 'load', result: 2, resultType: 'string', args: [], name: 's$0', access: 'read', loc: { line: 1, column: 1 } },
          { op: 'print', args: [2], loc: { line: 1, column: 1 } },
          { op: 'ret', args: [], loc: { line: 1, column: 1 } },
        ] },
      ],
    }],
  };
  const verdict = kr.verifyKir(mod);
  assert.equal(verdict.ok, false);
  assert.match(verdict.errors.join('\n'), /moved slot 's\$0'/);
});

test('kir: optimizer folds constants and preserves validity', () => {
  const opt = kr.optimizeKir(lower(`let p: i64 = 1 + 2 * 3; say p;`));
  assert.equal(kr.verifyKir(opt).ok, true);
  const text = kr.printKir(opt);
  assert.match(text, /const i64 7/);
  assert.doesNotMatch(text, /binop/);
});

test('kir: optimizer folds comparisons but not division by zero', () => {
  const opt = kr.optimizeKir(lower(`say 1 < 2;`));
  assert.match(kr.printKir(opt), /const bool true/);
  // 1 / 0 is rejected by the checker (KRY3005); via a constant variable
  // it must survive folding untouched (runtime trap semantics kept).
  const src = `let z: i64 = 1 - 1; say 10 / z;`;
  const opt2 = kr.optimizeKir(lower(src));
  assert.equal(kr.verifyKir(opt2).ok, true);
  assert.match(kr.printKir(opt2), /binop \//);
});

test('kir: optimizer CSE removes duplicated pure computation', () => {
  const src = `
fn f(a: i64, b: i64) -> i64 { return (a + b) + (a + b); }
say f(1, 2);
`;
  const raw = lower(src);
  const rawAdds = allInstrs(raw).filter(({ instr }) => instr.op === 'binop').length;
  const opt = kr.optimizeKir(raw);
  assert.equal(kr.verifyKir(opt).ok, true);
  const optAdds = allInstrs(opt).filter(({ instr }) => instr.op === 'binop').length;
  assert.equal(rawAdds, 3);
  assert.equal(optAdds, 2);
});

test('kir: optimizer DCE removes dead pure code but keeps effects', () => {
  const src = `
fn g() -> i64 { return 9; }
let unused: i64 = 1 + 2;
say g();
`;
  const opt = kr.optimizeKir(lower(src));
  assert.equal(kr.verifyKir(opt).ok, true);
  const text = kr.printKir(opt);
  assert.doesNotMatch(text, /binop/);
  assert.match(text, /call @g\(\)/);
});

test('kir: gate — emitC and emitLLVM accept verified programs', () => {
  const prog = parse(RICH);
  assert.doesNotThrow(() => kr.emitC(prog));
  assert.doesNotThrow(() => kr.emitLLVM(prog));
});

test('kir: CLI emit-kir writes KIR (and --opt release folds)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-kir-cli-'));
  const file = path.join(dir, 'prog.kr');
  fs.writeFileSync(file, 'let p: i64 = 1 + 2 * 3;\nsay p;\n');
  const plain = spawnSync('node', [CLI, 'emit-kir', file], { encoding: 'utf8' });
  assert.equal(plain.status, 0, plain.stderr);
  const plainText = fs.readFileSync(`${file}.kir`, 'utf8');
  assert.match(plainText, /KIR\) v1/);
  assert.match(plainText, /binop \*/);
  const rel = spawnSync('node', [CLI, 'emit-kir', file, '--opt', 'release'], { encoding: 'utf8' });
  assert.equal(rel.status, 0, rel.stderr);
  const relText = fs.readFileSync(`${file}.kir`, 'utf8');
  assert.match(relText, /const i64 7/);
  assert.doesNotMatch(relText, /binop/);
});

test('kir: printing is deterministic', () => {
  const mod = lower(RICH);
  assert.equal(kr.printKir(mod), kr.printKir(mod));
});

test('kir: strings and concurrency constructs lower explicitly', () => {
  const src = `
let c: chan<i64> = chan<i64>();
let s: string = "ab" + "cd";
send(c, len(s));
say recv(c);
`;
  const mod = lower(src);
  assert.equal(kr.verifyKir(mod).ok, true, JSON.stringify(kr.verifyKir(mod).errors));
  const text = kr.printKir(mod);
  assert.match(text, /builtin str_concat/);
  assert.match(text, /builtin chan_create/);
  assert.match(text, /builtin send/);
  assert.match(text, /builtin recv/);
});
