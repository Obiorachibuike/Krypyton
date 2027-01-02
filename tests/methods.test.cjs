// Krypton Stage 6b — methods (OOP) and array/string methods.
//
// `impl Type { fn m(self) ... fn n(&self) ... fn o(&mut self) ...
// fn new(...) ... }` declares methods on structs and enums. The
// checker desugars `recv.name(args)` in place to a plain call of the
// synthesized `Type__name` function (receiver inserted as argument
// 0, moved/borrowed per receiver kind), so the interpreter, KIR,
// and both backends execute ordinary calls. Arrays and strings get
// built-in methods through the same desugaring: concrete clones
// synthesized per (method, element type, length).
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
function stats(src) { return kr.interpretWithStats(parse(src)); }
function out(src) { return stats(src).output; }
function checkError(src) {
  try { kr.checkProgram(parse(src)); } catch (e) { return e; }
  assert.fail('expected a checker error');
}
let tmpSeq = 0;
function tmpFile(suffix) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kr6b-')), `f${tmpSeq++}${suffix}`);
}
function buildAndRunC(src, opt = 'debug') {
  const cFile = tmpFile('.c');
  const exe = cFile.slice(0, -2);
  fs.writeFileSync(cFile, kr.emitC(parse(src), 'standard', opt));
  const b = spawnSync('cc', ['-O0', '-fwrapv', '-o', exe, cFile, RUNTIME_C, '-lm', '-pthread'], { encoding: 'utf8' });
  if (b.status !== 0) return { buildError: b.stderr };
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout };
}
function buildAndRunLLVM(src, opt = 'debug') {
  const llFile = tmpFile('.ll');
  const exe = llFile.slice(0, -3);
  fs.writeFileSync(llFile, kr.emitLLVM(parse(src), 'standard', opt));
  const b = spawnSync('clang', ['-O0', '-o', exe, llFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  if (b.status !== 0) return { buildError: b.stderr };
  const r = spawnSync(exe, [], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout };
}

const PERSON = `
struct Person { name: string, age: i64 }
impl Person {
  fn new(name: string, age: i64) -> Person { return Person { name: name, age: age }; }
  fn greet(&self) -> string { return "Hi, I'm " + self.name; }
  fn birthday(&mut self) -> void { self.age = self.age + 1; }
  fn years(&self) -> i64 { return self.age; }
}
`;

// ---- OOP: receivers, associated functions, chaining ----

test('methods: value/shared/mut receivers and associated constructors', () => {
  assert.deepEqual(out(PERSON + `
let p = Person.new("Ada", 36);
say(p.greet());
p.birthday();
say(p.years());
`), ["Hi, I'm Ada", "37"]);
});

test('methods: &mut self methods chain through returned references', () => {
  assert.deepEqual(out(`
struct Counter { n: i64 }
impl Counter {
  fn new() -> Counter { return Counter { n: 0 }; }
  fn inc(&mut self) -> &mut Counter { self.n = self.n + 1; return self; }
  fn get(&self) -> i64 { return self.n; }
}
let c = Counter.new();
c.inc().inc().inc();
say(c.get());
`), ["3"]);
});

test('methods: methods call methods (incl. &mut reborrows)', () => {
  assert.deepEqual(out(`
struct Rect { w: i64, h: i64 }
impl Rect {
  fn area(&self) -> i64 { return self.w * self.h; }
  fn double_area(&self) -> i64 { return self.area() * 2; }
  fn scale(&mut self, k: i64) -> void { self.w = self.w * k; self.h = self.h * k; }
}
let r = Rect { w: 3, h: 4 };
say(r.double_area());
r.scale(2);
say(r.area());
`), ["24", "48"]);
  assert.deepEqual(out(`
struct P { x: i64 }
impl P {
  fn inc(&mut self) -> void { self.x = self.x + 1; }
  fn twice(&mut self) -> void { self.inc(); self.inc(); }
}
let p = P { x: 0 };
p.twice();
say(p.x);
`), ["2"]);
});

test('methods: by-value self consumes; shared receivers auto-borrow and deref', () => {
  assert.deepEqual(out(`
struct P { s: string }
impl P { fn consume(self) -> i64 { return len(self.s); } }
let p = P { s: "hello" };
say(p.consume());
`), ["5"]);
  assert.equal(checkError(`
struct P { s: string }
impl P { fn consume(self) -> i64 { return len(self.s); } }
let p = P { s: "hello" };
say(p.consume());
say(p.s);
`).code, 'KRY4001');
  // &self / &mut self methods on reference variables (auto-deref/reborrow)
  assert.deepEqual(out(`
struct P { x: i64 }
impl P {
  fn get(&self) -> i64 { return self.x; }
  fn set(&mut self, v: i64) -> void { self.x = v; }
}
let p = P { x: 1 };
let r = &p;
say(r.get());
let m = &mut p;
m.set(42);
say(p.x);
`), ["1", "42"]);
});

test('methods: generic structs get generic impls (monomorphized)', () => {
  assert.deepEqual(out(`
struct Pair<T> { first: T, second: T }
impl Pair<T> {
  fn swap(&mut self) -> void { let t: T = self.first; self.first = self.second; self.second = t; }
  fn fst(&self) -> T { return self.first; }
}
let p = Pair<i64> { first: 1, second: 2 };
p.swap();
say(p.fst());
say(p.second);
`), ["2", "1"]);
  // associated functions infer the impl type parameters from arguments
  assert.deepEqual(out(`
struct Box<T> { v: T }
impl Box<T> {
  fn wrap(v: T) -> Box<T> { return Box<T> { v: v }; }
  fn get(&self) -> T { return self.v; }
}
let b = Box.wrap("hi");
say(b.get());
`), ["hi"]);
});

test('methods: enum methods and match on &self', () => {
  assert.deepEqual(out(`
enum Color { Red, Green, Blue }
impl Color {
  fn label(self) -> string { match self { Color.Red => { return "red"; } Color.Green => { return "green"; } Color.Blue => { return "blue"; } } }
  fn is_red(&self) -> bool { match self { Color.Red => { return true; } _ => { return false; } } }
  fn favorite() -> Color { return Color.Red; }
}
let c: Color = Color.favorite();
say(c.label());
say(c.is_red());
say(Color.Blue.label());
`), ["red", "false", "blue"]);
});

test('methods: field and method may share a name; fields still win bare access', () => {
  assert.deepEqual(out(`
struct P { x: i64 }
impl P { fn x(&self) -> i64 { return self.x * 10; } }
let p = P { x: 4 };
say(p.x);
say(p.x());
`), ["4", "40"]);
});

test('methods: desugaring leaves plain mangled calls (KIR shape)', () => {
  const program = parse(PERSON + `
let p = Person.new("Ada", 36);
say(p.greet());
`);
  kr.checkProgram(program);
  // no methodCall nodes survive checking anywhere in the AST
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') {
      assert.notEqual(node.kind, 'methodCall', 'methodCall survived the checker');
      Object.values(node).forEach(walk);
    }
  };
  walk(program);
  const mod = kr.lowerToKir(program);
  assert.deepEqual(kr.verifyKir(mod).errors, []);
  const text = kr.printKir(mod);
  assert.match(text, /fn Person__greet\(/);
  assert.match(text, /fn Person__new\(/);
  assert.match(text, /call @Person__greet/);
});

// ---- array methods ----

test('arrays: read methods (len/contains/index_of/count/sum/min/max)', () => {
  assert.deepEqual(out(`
let a: [i64; 5] = [5, 2, 8, 2, 9];
say(a.len());
say(a.is_empty());
say(a.contains(8));
say(a.contains(7));
say(a.index_of(2));
say(a.index_of(7));
say(a.count(2));
say(a.sum());
`), ["5", "false", "true", "false", "1", "-1", "2", "26"]);
  assert.deepEqual(out(`
fn show(o: Option<i64>) -> void { if isSome(o) { say(unwrapOr(o, -1)); } else { say("none"); } }
let a: [i64; 3] = [5, 2, 8];
show(a.min());
show(a.max());
show(a.first());
show(a.last());
`), ["2", "8", "5", "8"]);
});

test('arrays: mutating methods (sort/fill/swap/rotate/reverse)', () => {
  assert.deepEqual(out(`
let a: [i64; 5] = [5, 2, 8, 2, 9];
a.sort();
say(a[0]); say(a[1]); say(a[2]); say(a[3]); say(a[4]);
a.swap(0, 4);
say(a[0]); say(a[4]);
a.fill(3);
say(a.sum());
a.rotate(2);
say(a[0]);
let r = a.reverse();
say(r[0]);
say(a[0]);
`), ["2", "2", "5", "8", "9", "9", "2", "15", "3", "3", "3"]);
});

test('arrays: join for string arrays; contains/index_of for strings', () => {
  assert.deepEqual(out(`
let parts: [string; 3] = ["a", "b", "c"];
say(parts.join(", "));
say(parts.contains("b"));
say(parts.index_of("y"));
`), ["a, b, c", "true", "-1"]);
});

test('arrays: methods on nested/index/field receivers', () => {
  assert.deepEqual(out(`
let grid: [[i64; 2]; 2] = [[1, 2], [3, 4]];
say(grid[0].sum());
grid[1].fill(9);
say(grid[1].sum());
`), ["3", "18"]);
  assert.deepEqual(out(`
struct Team { scores: [i64; 3] }
impl Team {
  fn total(&self) -> i64 { return self.scores.sum(); }
  fn bonus(&mut self) -> void { self.scores.fill(10); }
}
let t = Team { scores: [1, 2, 3] };
say(t.total());
t.bonus();
say(t.total());
`), ["6", "30"]);
});

test('arrays: f64 sum/sort; first/last on empty via Option', () => {
  assert.deepEqual(out(`
let a: [f64; 3] = [1.5, 2.5, 0.5];
say(a.sum());
a.sort();
say(a[0]);
`), ["4.5", "0.5"]);
  assert.deepEqual(out(`
fn show(o: Option<bool>) -> void { if isSome(o) { say("some"); } else { say("none"); } }
let a: [bool; 1] = [true];
show(a.first());
show(a.last());
`), ["some", "some"]);
});

test('strings: len()/is_empty() methods', () => {
  assert.deepEqual(out(`
let s: string = "hello";
say(s.len());
say(s.is_empty());
let e: string = "";
say(e.is_empty());
say(e.len());
`), ["5", "false", "true", "0"]);
});

// ---- errors ----

test('methods: unknown method errors list what exists', () => {
  const e1 = checkError(PERSON + `
let p = Person.new("Ada", 36);
say(p.nope());
`);
  assert.equal(e1.code, 'KRY3022');
  assert.match(e1.message, /available methods: new, greet, birthday, years/);
  const e2 = checkError(`
let a: [i64; 2] = [1, 2];
say(a.nope());
`);
  assert.equal(e2.code, 'KRY3022');
  assert.match(e2.message, /sort/);
  // bare field access on a method name hints at the call form
  const e3 = checkError(PERSON + `
let p = Person.new("Ada", 36);
say(p.greet);
`);
  assert.equal(e3.code, 'KRY3022');
  assert.match(e3.message, /method 'greet'/);
});

test('methods: borrow discipline through receivers', () => {
  // &mut method through a shared reference
  assert.equal(checkError(`
struct P { x: i64 }
impl P { fn bump(&mut self) -> void { self.x = self.x + 1; } }
fn take(r: &P) -> void { r.bump(); }
let p = P { x: 1 };
take(&p);
`).code, 'KRY4007');
  // associated fn called on a value / instance method called on the type
  assert.match(checkError(PERSON + `
let p = Person.new("Ada", 36);
say(p.new("Bob", 1));
`).message, /associated function/);
  assert.match(checkError(PERSON + `
say(Person.greet());
`).message, /instance method/);
});

test('methods: impl validation errors', () => {
  assert.match(checkError(`
impl Nope { fn m(&self) -> i64 { return 1; } }
`).message, /unknown type 'Nope'/);
  assert.match(checkError(`
struct P { x: i64 }
impl P {
  fn m(&self) -> i64 { return 1; }
  fn m(&self) -> i64 { return 2; }
}
`).message, /Duplicate method 'm'/);
  assert.match(checkError(`
struct Pair<T> { a: T }
impl Pair { fn m(&self) -> i64 { return 1; } }
`).message, /must declare its type parameters/);
});

test('arrays: element-type constraints are enforced', () => {
  assert.match(checkError(`
let a: [i64; 2] = [1, 2];
say(a.join(", "));
`).message, /requires a \[string; N\] array/);
  assert.match(checkError(`
let a: [string; 2] = ["x", "y"];
a.fill("z");
`).message, /requires a Copy element type/);
  assert.match(checkError(`
struct P { x: i64 }
let a: [P; 2] = [P { x: 1 }, P { x: 2 }];
say(a.contains(a[0]));
`).message, /equality-comparable/);
  assert.match(checkError(`
let a: [string; 2] = ["x", "y"];
say(a.min());
`).message, /i64 or f64/);
});

// ---- formatter ----

test('methods: formatter round-trips impl blocks and method calls', () => {
  const src = PERSON + `
let p = Person.new("Ada", 36);
p.birthday();
say(p.greet());
let a: [i64; 3] = [3, 1, 2];
a.sort();
say(a.sum());
`;
  const formatted = kr.formatProgram(parse(src));
  assert.match(formatted, /impl Person \{/);
  assert.match(formatted, /fn greet\(&self\)/);
  assert.match(formatted, /fn birthday\(&mut self\)/);
  assert.match(formatted, /p\.greet\(\)/);
  assert.match(formatted, /a\.sort\(\)/);
  assert.deepEqual(kr.interpretWithStats(parse(formatted)).output, ["Hi, I'm Ada", "6"]);
});

// ---- exhaustive match regression (found via enum methods) ----

test('match: exhaustive all-returning match verifies in KIR (plain functions too)', () => {
  const mod = kr.lowerToKir(parse(`
enum Color { Red, Green, Blue }
fn label(c: Color) -> string { match c { Color.Red => { return "red"; } Color.Green => { return "green"; } Color.Blue => { return "blue"; } } }
say(label(Color.Green));
`));
  assert.deepEqual(kr.verifyKir(mod).errors, []);
});

// ---- native execution ----

test('methods: native C and LLVM match the interpreter', { skip: !HAS_CC && !HAS_CLANG && 'no C compiler or clang' }, () => {
  const programs = [
    PERSON + `
let p = Person.new("Ada", 36);
say(p.greet());
p.birthday();
say(p.years());
`,
    `
let a: [i64; 5] = [5, 2, 8, 2, 9];
a.sort();
a.rotate(2);
say(a[0]);
say(a.sum());
let r = a.reverse();
say(r.sum());
`,
    `
struct Counter { n: i64 }
impl Counter {
  fn new() -> Counter { return Counter { n: 0 }; }
  fn inc(&mut self) -> &mut Counter { self.n = self.n + 1; return self; }
  fn get(&self) -> i64 { return self.n; }
}
let c = Counter.new();
c.inc().inc().inc();
say(c.get());
`,
    `
enum Color { Red, Green, Blue }
impl Color {
  fn label(self) -> string { match self { Color.Red => { return "red"; } Color.Green => { return "green"; } Color.Blue => { return "blue"; } } }
}
say(Color.Blue.label());
`,
    `
let parts: [string; 3] = ["a", "b", "c"];
say(parts.join(", "));
fn show(o: Option<i64>) -> void { if isSome(o) { say(unwrapOr(o, -1)); } else { say("none"); } }
let a: [i64; 3] = [5, 2, 8];
show(a.min());
`,
  ];
  for (const src of programs) {
    const expected = out(src).join('\n') + '\n';
    if (HAS_CC) {
      for (const opt of ['debug', 'release']) {
        const r = buildAndRunC(src, opt);
        assert.equal(r.buildError, undefined, `C ${opt}: ${r.buildError}`);
        assert.equal(r.status, 0);
        assert.equal(r.stdout, expected);
      }
    }
    if (HAS_CLANG) {
      const r = buildAndRunLLVM(src, 'debug');
      assert.equal(r.buildError, undefined, `LLVM: ${r.buildError}`);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, expected);
    }
  }
});
