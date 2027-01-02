const test = require('node:test');
const assert = require('node:assert/strict');
const kr = require('../dist/index.js');

function parse(src) { return new kr.Parser(kr.tokenize(src)).parse(); }
function run(src) { return kr.interpret(parse(src)); }
function check(src) { kr.checkProgram(parse(src)); }

test('functions: recursion and calls', () => {
  const out = run(`
fn fib(n: i64) -> i64 {
  if n < 2 { return n; }
  return fib(n - 1) + fib(n - 2);
}
say fib(10);`);
  assert.deepEqual(out, ['55']);
});

test('functions: forward references between functions are allowed', () => {
  const out = run(`
say later();
fn later() -> i64 { return 7; }`);
  assert.deepEqual(out, ['7']);
});

test('control flow: while loop with compound assignment', () => {
  const out = run(`
let i: i64 = 0;
let total: i64 = 0;
while i < 5 { total += i; i += 1; }
say total;`);
  assert.deepEqual(out, ['10']);
});

test('control flow: if/else branches', () => {
  const out = run(`
let x: i64 = 3;
if x > 10 { say "big"; } else { say "small"; }
if x == 3 { say "three"; }`);
  assert.deepEqual(out, ['small', 'three']);
});

test('assignment to a let variable; compound operators', () => {
  const out = run(`
let x: i64 = 10;
x = x * 2;
x -= 5;
x /= 3;
say x;
say x % 4;`);
  assert.deepEqual(out, ['5', '1']);
});

test('comparison and logical operators, short-circuit evaluation', () => {
  const out = run(`
fn side() -> bool { say "side"; return true; }
say 1 < 2 && 2 <= 2;
say false && side();
say true || side();
say !false;
say "a" == "a";
say "a" != "b";`);
  assert.deepEqual(out, ['true', 'false', 'true', 'true', 'true', 'true']);
});

test('numeric types: i64 division truncates, f64 promotion, explicit casts', () => {
  const out = run(`
say 7 / 2;
say 7.0 / 2;
say 1 + 2.5;
say i64(2.9);
say f64(3);`);
  assert.deepEqual(out, ['3', '3.5', '3.5', '2', '3']);
});

test('out-of-range numeric literals are rejected instead of emitting invalid native constants', () => {
  assert.throws(() => check(`say 99999999999999999999;`), /KRY3002.*exceeds the i64 range/);
  assert.throws(() => check(`say 1e999;`), /KRY3002.*out of range/);
});

test('booleans print as true/false in the interpreter', () => {
  assert.deepEqual(run(`say true; say false;`), ['true', 'false']);
});

test('built-ins: len (bytes), abs, min, max, sha256 known vectors', () => {
  const out = run(`
say len("hello");
say len("");
say abs(-5);
say abs(-2.5);
say min(3, 7);
say max(3, 7);
say sha256("abc");
say sha256("");`);
  assert.deepEqual(out, [
    '5', '0', '5', '2.5', '3', '7',
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  ]);
});

test('shadowing in a nested block does not affect the outer variable', () => {
  const out = run(`
let x: i64 = 1;
{ let x: i64 = 2; say x; }
say x;`);
  assert.deepEqual(out, ['2', '1']);
});

test('duplicate declaration in the same scope is rejected', () => {
  assert.throws(() => check(`let x: i64 = 1; let x: i64 = 2;`), /KRY3003/);
});

test('assignment to a const is rejected (KRY3009)', () => {
  assert.throws(() => check(`const x: i64 = 1; x = 2;`), /KRY3009.*const/);
  assert.throws(() => check(`const x: i64 = 1; x += 2;`), /KRY3009/);
});

test('diagnostics carry the real source location, not 1:1', () => {
  assert.throws(() => check(`let a: i64 = 1;\nlet b: i64 = 2;\nsay missing;`), /KRY3001 at 3:5: Unknown variable 'missing'/);
});

test('type errors: annotation mismatch, condition type, return rules', () => {
  assert.throws(() => check(`let x: i64 = 1.5;`), /KRY3004.*Cannot assign f64 to variable 'x' of type i64/);
  assert.throws(() => check(`if 1 { say 1; }`), /KRY3019/);
  assert.throws(() => check(`fn f() -> i64 { return "x"; }`), /KRY3008/);
  assert.throws(() => check(`fn f(x: i64) -> i64 { if x > 0 { return 1; } } say f(1);`), /KRY3012/);
  assert.throws(() => check(`return 1;`), /outside a function/);
});

test('call errors: unknown function and wrong arity', () => {
  assert.throws(() => check(`say nope(1);`), /KRY3006.*Unknown function 'nope'/);
  assert.throws(() => check(`fn f(x: i64) -> i64 { return x; } say f(1, 2);`), /KRY3007/);
  assert.throws(() => check(`fn f(x: i64) -> i64 { return x; } say f("s");`), /KRY3004/);
});

test('literal division by zero is a compile-time error; variable zero errors at runtime', () => {
  assert.throws(() => check(`say 1 / 0;`), /KRY3005/);
  assert.throws(() => run(`let d: i64 = 0; say 1 / d;`), /KRY5001.*Division by zero/);
});

test('ownership: string move invalidates the source variable (KRY4001)', () => {
  assert.throws(() => check(`
let s: string = "a";
let t: string = s;
say s;`), /KRY4001.*Use of moved value 's'/);
});

test('ownership: i64/f64/bool are Copy types and may be reused', () => {
  const out = run(`
let n: i64 = 21;
let m: i64 = n;
say n + m;
let b: bool = true;
say b && b;`);
  assert.deepEqual(out, ['42', 'true']);
});

test('ownership: passing a string by value to a function moves it', () => {
  assert.throws(() => check(`
fn consume(s: string) -> void { say s; }
let a: string = "x";
consume(a);
say a;`), /KRY4001/);
});

test('ownership: built-ins len/sha256 borrow and do not move their argument', () => {
  const out = run(`
let a: string = "hello";
say len(a);
say sha256(a) == sha256("hello");
say a;`);
  assert.deepEqual(out, ['5', 'true', 'hello']);
});

test('ownership: assignment reinitialises a moved variable', () => {
  const out = run(`
let s: string = "a";
let t: string = s;
s = "b";
say s;
say t;`);
  assert.deepEqual(out, ['b', 'a']);
});

test('ownership: a move on one branch merges conservatively after the if', () => {
  assert.throws(() => check(`
let s: string = "a";
if true { let t: string = s; say t; }
say s;`), /KRY4001/);
});

test('ownership: moving the same string inside a loop body is rejected', () => {
  assert.throws(() => check(`
let s: string = "a";
let i: i64 = 0;
while i < 2 { let t: string = s; say t; i += 1; }`), /KRY4001/);
});

test('returning a moved string transfers ownership to the caller', () => {
  const out = run(`
fn ident(s: string) -> string { return s; }
let a: string = "kept-by-caller";
let b: string = ident(a);
say b;`);
  assert.deepEqual(out, ['kept-by-caller']);
});

test('formatter is idempotent and preserves semantics', () => {
  const src = 'fn f( x:i64 )->i64{let y=x+1;if y>10{return y;}else{return 0;}} say f(41); say f(1);';
  const once = kr.formatProgram(parse(src));
  const twice = kr.formatProgram(parse(once));
  assert.equal(once, twice);
  assert.deepEqual(run(once), run(src));
  assert.match(once, /fn f\(x: i64\) -> i64 \{/);
});

test('checkProgramDetailed reports unused variables as warnings, not errors', () => {
  const result = kr.checkProgramDetailed(parse(`let unused: i64 = 1; say 2;`));
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /KRYW001.*unused variable 'unused'/);
  check(`let _unused: i64 = 1; say 2;`); // underscore-prefixed names are exempt
});

test('runTests executes test_* functions and reports failures without throwing', () => {
  const program = parse(`
fn test_ok() -> bool { return 1 == 1; }
fn test_bad() -> bool { return false; }
fn test_void() -> void { say "noise"; }
fn not_a_test() -> bool { return false; }`);
  const results = kr.runTests(program);
  assert.deepEqual(results.map((r) => [r.name, r.passed]), [
    ['test_ok', true], ['test_bad', false], ['test_void', true],
  ]);
});
