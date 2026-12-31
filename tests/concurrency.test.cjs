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
function run(src) { return kr.interpret(parse(src)); }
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

function compileAndRunC(src) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-conc-c-'));
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(src)));
  const b = spawnSync('cc', ['-O2', '-fwrapv', '-Wall', '-o', exe, cFile, RUNTIME_C, '-lm', '-pthread'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const FORK_JOIN = `
fn worker(result: chan<i64>, base: i64) -> void {
  send(result, base * 2);
}
let c: chan<i64> = chan<i64>();
let w: chan<i64> = dup(c);
let t: task = spawn worker(w, 21);
let v: i64 = recv(c);
join(t);
say v;
`;

const PING_PONG = `
fn echo_task(req: chan<i64>, resp: chan<i64>) -> void {
  let v: i64 = recv(req);
  send(resp, v + 1);
}
let req: chan<i64> = chan<i64>();
let resp: chan<i64> = chan<i64>();
let rq: chan<i64> = dup(req);
let rp: chan<i64> = dup(resp);
let t: task = spawn echo_task(rq, rp);
send(req, 41);
say recv(resp);
join(t);
`;

const TWO_PRODUCERS = `
fn producer(out: chan<i64>, base: i64) -> void {
  send(out, base);
  send(out, base + 1);
  send(out, base + 2);
}
let c: chan<i64> = chan<i64>();
let a: chan<i64> = dup(c);
let b: chan<i64> = dup(c);
let t1: task = spawn producer(a, 10);
let t2: task = spawn producer(b, 20);
let total: i64 = 0;
let i: i64 = 0;
while i < 6 {
  total += recv(c);
  i += 1;
}
join(t1);
join(t2);
say total;
`;

// ------------------------------------------------------------ interpreter

test('concurrency: fork-join over a channel (interpreter)', () => {
  assert.deepEqual(run(FORK_JOIN), ['42']);
});

test('concurrency: ping-pong requires true interleaving (interpreter)', () => {
  assert.deepEqual(run(PING_PONG), ['42']);
});

test('concurrency: two producers, order-insensitive sum (interpreter)', () => {
  assert.deepEqual(run(TWO_PRODUCERS), ['96']);
});

test('concurrency: f64 and bool channels (interpreter)', () => {
  const out = run(`
fn w(out: chan<f64>, flag: chan<bool>) -> void {
  send(out, 1.5);
  send(flag, true);
}
let c: chan<f64> = chan<f64>();
let f: chan<bool> = chan<bool>();
let cw: chan<f64> = dup(c);
let fw: chan<bool> = dup(f);
let t: task = spawn w(cw, fw);
say recv(c);
say recv(f);
join(t);`);
  assert.deepEqual(out, ['1.5', 'true']);
});

test('concurrency: spawned task sees a snapshot of by-value arguments', () => {
  const out = run(`
fn add_and_send(out: chan<i64>, v: i64) -> void {
  send(out, v + 100);
}
let c: chan<i64> = chan<i64>();
let w: chan<i64> = dup(c);
let base: i64 = 1;
let t: task = spawn add_and_send(w, base);
base = 2;
say recv(c);
join(t);
say base;`);
  assert.deepEqual(out, ['101', '2']);
});

test('concurrency: receiving from an empty channel with no senders deadlocks (KRY5005)', () => {
  assert.throws(() => run(`
let c: chan<i64> = chan<i64>();
say recv(c);`), /KRY5005/);
});

test('concurrency: circular wait deadlocks (KRY5005)', () => {
  assert.throws(() => run(`
fn w(req: chan<i64>, resp: chan<i64>) -> void {
  let v: i64 = recv(req);
  send(resp, v);
}
let req: chan<i64> = chan<i64>();
let resp: chan<i64> = chan<i64>();
let rq: chan<i64> = dup(req);
let rp: chan<i64> = dup(resp);
let t: task = spawn w(rq, rp);
join(t);
say recv(resp);`), /KRY5005/);
});

// ------------------------------------------------------------ checker rejects

test('reject KRY4014: passing a reference to a spawned task', () => {
  const e = checkError(`
fn w(p: &i64) -> void { say *p; }
let x: i64 = 1;
let t: task = spawn w(&x);
join(t);`);
  assert.equal(e.code, 'KRY4014');
});

test('reject KRY3030: spawning a function that returns a value', () => {
  const e = checkError(`
fn w() -> i64 { return 1; }
let t: task = spawn w();
join(t);`);
  assert.equal(e.code, 'KRY3030');
});

test('reject KRY4001: using a channel endpoint after it was moved into a task', () => {
  const e = checkError(`
fn w(c: chan<i64>) -> void { send(c, 1); }
let c: chan<i64> = chan<i64>();
let t: task = spawn w(c);
send(c, 2);
join(t);`);
  assert.equal(e.code, 'KRY4001');
});

test('reject KRY4001: joining the same task twice', () => {
  const e = checkError(`
fn w() -> void { say 1; }
let t: task = spawn w();
join(t);
join(t);`);
  assert.equal(e.code, 'KRY4001');
});

test('reject KRY3004: sending a value of the wrong type', () => {
  const e = checkError(`
let c: chan<i64> = chan<i64>();
send(c, "nope");`);
  assert.equal(e.code, 'KRY3004');
});

test('reject KRY3029: channel element type outside {i64, f64, bool}', () => {
  const e = checkError(`let c: chan<string> = chan<string>();`);
  assert.equal(e.code, 'KRY3029');
});

test('reject KRY3004: joining a non-task value', () => {
  const e = checkError(`
let x: i64 = 1;
join(x);`);
  assert.equal(e.code, 'KRY3004');
});

test('reject KRY3006: spawning a built-in', () => {
  const e = checkError(`
let t: task = spawn len("x");
join(t);`);
  assert.equal(e.code, 'KRY3006');
});

test('reject KRY3101: concurrency under the minimal runtime profile', () => {
  const e = checkError(`
fn w(c: chan<i64>) -> void { send(c, 1); }
let c: chan<i64> = chan<i64>();
let t: task = spawn w(c);
join(t);`, { runtimeProfile: 'minimal' });
  assert.equal(e.code, 'KRY3101');
});

test('reject KRY3102: concurrency programs are rejected by the LLVM backend', () => {
  assert.throws(() => kr.emitLLVM(parse(FORK_JOIN)), /KRY3102/);
});

// ------------------------------------------------------------ native C

test('native C: fork-join channel program matches the interpreter', { skip: !HAS_CC }, () => {
  assert.equal(compileAndRunC(FORK_JOIN), '42');
});

test('native C: ping-pong channel program matches the interpreter', { skip: !HAS_CC }, () => {
  assert.equal(compileAndRunC(PING_PONG), '42');
});

test('native C: two producers sum deterministically', { skip: !HAS_CC }, () => {
  assert.equal(compileAndRunC(TWO_PRODUCERS), '96');
});

test('native C: f64 channel round-trip (separate worker thread)', { skip: !HAS_CC }, () => {
  const out = compileAndRunC(`
fn w(out: chan<f64>) -> void { send(out, 2.5); }
let c: chan<f64> = chan<f64>();
let cw: chan<f64> = dup(c);
let t: task = spawn w(cw);
say recv(c);
join(t);`);
  assert.equal(out, '2.5');
});

// ------------------------------------------------------------ shipped example + CLI

test('concurrency: shipped examples/concurrency.kr prints 42 twice (interpreter and CLI)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'examples', 'concurrency.kr'), 'utf8');
  assert.deepEqual(run(src), ['42', '42']);
  const res = spawnSync(process.execPath, [CLI, 'run', 'examples/concurrency.kr'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), '42\n42');
});

test('concurrency: example builds and runs natively via the CLI (C backend)', { skip: !HAS_CC }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-conc-cli-'));
  const exe = path.join(dir, 'conc');
  const b = spawnSync(process.execPath, [CLI, 'build', 'examples/concurrency.kr', '--backend', 'c', '-o', exe], { encoding: 'utf8', cwd: ROOT });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync(exe, [], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '42\n42');
});
