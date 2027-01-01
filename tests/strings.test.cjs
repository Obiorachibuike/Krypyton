// Krypton v0.5.1 — length-aware string runtime.
// One string model in every engine: UTF-8 bytes + explicit byte
// length. len() counts bytes; chars()/s[i]/slice() count code points;
// embedded NULs are ordinary data. Interpreter, C, and LLVM outputs
// must agree byte for byte.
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
const BS = String.fromCharCode(92); // backslash, for Krypton \0 escapes

function parse(src) { return new kr.Parser(kr.tokenize(src)).parse(); }
function runLines(src) { return kr.interpret(parse(src)); }
function interpBytes(src) { return Buffer.from(runLines(src).join('\n') + '\n', 'utf8'); }
function checkError(src) {
  try {
    kr.checkProgram(parse(src));
  } catch (e) {
    return e;
  }
  assert.fail(`expected a compile-time rejection for:\n${src}`);
}
function hasTool(cmd) { return spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0; }
const HAS_CC = hasTool('cc');
const HAS_CLANG = hasTool('clang');
function hasAsan() {
  const dir = tmpdir('krypton-str-asan-probe-');
  const cFile = path.join(dir, 'probe.c');
  fs.writeFileSync(cFile, 'int main(void){return 0;}\n');
  const b = spawnSync('cc', ['-fsanitize=address', '-o', path.join(dir, 'probe'), cFile], { encoding: 'utf8' });
  return b.status === 0;
}
const HAS_ASAN = hasAsan();

function tmpdir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function buildC(src, extraFlags = []) {
  const dir = tmpdir('krypton-str-c-');
  const cFile = path.join(dir, 'prog.c');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(cFile, kr.emitC(parse(src)));
  const b = spawnSync('cc', ['-O2', '-fwrapv', '-Wall', ...extraFlags, '-o', exe, cFile, RUNTIME_C, '-lm', '-pthread'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  return exe;
}

function buildLlvm(src) {
  const dir = tmpdir('krypton-str-ll-');
  const llFile = path.join(dir, 'prog.ll');
  const exe = path.join(dir, 'prog');
  fs.writeFileSync(llFile, kr.emitLLVM(parse(src)));
  const b = spawnSync('clang', ['-O2', '-o', exe, llFile, RUNTIME_C, '-lm'], { encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);
  return exe;
}

function runExe(exe, options = {}) {
  return spawnSync(exe, [], { timeout: 15000, ...options });
}

// Byte-exact parity across every available engine.
function assertAllEnginesBytes(src, expectedText) {
  const expected = Buffer.from(expectedText, 'utf8');
  assert.deepEqual(interpBytes(src), expected, 'interpreter');
  if (HAS_CC) {
    assert.deepEqual(runExe(buildC(src)).stdout, expected, 'C backend');
  }
  if (HAS_CLANG) {
    assert.deepEqual(runExe(buildLlvm(src)).stdout, expected, 'LLVM backend');
  }
}

test('strings: empty string (all engines)', () => {
  const src = `
let s: string = "";
say len(s);
say chars(s);
say s + "x";
say slice(s, 0, 0) == "";
say "" == "";
`;
  assertAllEnginesBytes(src, '0\n0\nx\ntrue\ntrue\n');
});

test('strings: compound += concatenation (all engines)', () => {
  const src = `
let s: string = "ab";
s += "cd";
s += s;
say s;
say len(s);
`;
  assertAllEnginesBytes(src, 'abcdabcd\n8\n');
});

test('strings: ASCII length, concatenation, comparison (all engines)', () => {
  const src = `
let a: string = "foo";
let b: string = "bar";
say a + b;
say a + b == "foobar";
say a == b;
say a != b;
say len(a + b);
`;
  assertAllEnginesBytes(src, 'foobar\ntrue\nfalse\ntrue\n6\n');
});

test('strings: embedded NUL via \\0 escape is preserved (all engines)', () => {
  const src = `
let s: string = "a${BS}0b";
say len(s);
say s;
say s == "a${BS}0b";
say s == "a";
say slice(s, 1);
`;
  const expected = Buffer.concat([
    Buffer.from('3\na', 'utf8'),
    Buffer.from([0x00]),
    Buffer.from('b\ntrue\nfalse\n', 'utf8'),
    Buffer.from([0x00]),
    Buffer.from('b\n', 'utf8'),
  ]);
  assert.deepEqual(interpBytes(src), expected, 'interpreter');
  if (HAS_CC) assert.deepEqual(runExe(buildC(src)).stdout, expected, 'C backend');
  if (HAS_CLANG) assert.deepEqual(runExe(buildLlvm(src)).stdout, expected, 'LLVM backend');
});

test('strings: raw NUL byte inside a literal is preserved (all engines)', () => {
  const src = 'let s: string = "a' + String.fromCharCode(0) + 'b";\nsay len(s);\nsay s;\n';
  const expected = Buffer.concat([
    Buffer.from('3\na', 'utf8'),
    Buffer.from([0x00]),
    Buffer.from('b\n', 'utf8'),
  ]);
  assert.deepEqual(interpBytes(src), expected, 'interpreter');
  if (HAS_CC) assert.deepEqual(runExe(buildC(src)).stdout, expected, 'C backend');
  if (HAS_CLANG) assert.deepEqual(runExe(buildLlvm(src)).stdout, expected, 'LLVM backend');
});

test('strings: multibyte UTF-8 — byte length vs code-point indexing/slicing/chars (all engines)', () => {
  const src = `
let s: string = "héllo";
say len(s);
say chars(s);
say s[1];
say slice(s, 0, 2);
say slice(s, 1);
say chars("a😀bcd");
say len("é");
say "😀"[0];
say slice("ab😀x", 3);
`;
  assertAllEnginesBytes(src, '6\n5\né\nhé\néllo\n5\n2\n😀\nx\n');
});

test('strings: concatenation with borrowed operands incl. &string (all engines)', () => {
  const src = `
fn exclaim(s: &string) -> string {
  return s + "!";
}
fn first(s: &string) -> string {
  return s[0];
}
let w: string = "wow";
say exclaim(&w);
say first(&w);
say exclaim(&w) == "wow!";
`;
  assertAllEnginesBytes(src, 'wow!\nw\ntrue\n');
});

test('strings: function arguments, returns, and struct fields (all engines)', () => {
  const src = `
struct Wrap { text: string }
fn greet(name: string) -> string {
  return "hi " + name;
}
fn wrap_len(w: Wrap) -> i64 {
  return len(w.text);
}
let g: string = greet("a${BS}0b");
say g;
say len(g);
let w = Wrap { text: "xy" + "z" };
say w.text;
say wrap_len(w);
`;
  const expected = Buffer.concat([
    Buffer.from('hi a', 'utf8'),
    Buffer.from([0x00]),
    Buffer.from('b\n6\nxyz\n3\n', 'utf8'),
  ]);
  assert.deepEqual(interpBytes(src), expected, 'interpreter');
  if (HAS_CC) assert.deepEqual(runExe(buildC(src)).stdout, expected, 'C backend');
  if (HAS_CLANG) assert.deepEqual(runExe(buildLlvm(src)).stdout, expected, 'LLVM backend');
});

test('strings: repeated concatenation in a loop (all engines)', () => {
  const src = `
let s: string = "";
let i: i64 = 0;
while i < 200 {
  s += "ab";
  i += 1;
}
say len(s);
say chars(s);
say slice(s, 398);
`;
  assertAllEnginesBytes(src, '400\n400\nab\n');
});

test('strings: sha256 hashes the exact bytes, consistently across engines', () => {
  const src = `
say sha256("abc");
say sha256("a${BS}0b");
say sha256("");
`;
  const lines = runLines(src);
  assert.equal(lines[0], 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(lines[2], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assertAllEnginesBytes(src, lines.join('\n') + '\n');
});

test('strings: string + number is KRY3002', () => {
  const e = checkError('let s: string = "a" + 1;');
  assert.equal(e.code, 'KRY3002');
});

test('strings: non-i64 string index is KRY3004', () => {
  const e = checkError('let s: string = "abc"; say s[1.5];');
  assert.equal(e.code, 'KRY3004');
});

test('strings: writing a string element is KRY4013 (immutable)', () => {
  const e = checkError('let s: string = "abc"; s[0] = "x";');
  assert.equal(e.code, 'KRY4013');
});

test('strings: interpreter string index out of bounds is KRY5007', () => {
  assert.throws(() => runLines('let s: string = "abc"; say s[3];'), /KRY5007/);
  assert.throws(() => runLines('let s: string = "abc"; say s[-1];'), /KRY5007/);
});

test('strings: interpreter slice out of bounds is KRY5007', () => {
  assert.throws(() => runLines('let s: string = "abc"; say slice(s, 0, 4);'), /KRY5007/);
  assert.throws(() => runLines('let s: string = "abc"; say slice(s, 2, 1);'), /KRY5007/);
});

test('strings: native C aborts on string index out of bounds', { skip: !HAS_CC && 'cc not available' }, () => {
  const exe = buildC('let s: string = "abc"; say s[9];');
  const r = runExe(exe);
  assert.notEqual(r.status, 0);
});

test('strings: native LLVM aborts on string index out of bounds', { skip: !HAS_CLANG && 'clang not available' }, () => {
  const exe = buildLlvm('let s: string = "abc"; say s[9];');
  const r = runExe(exe);
  assert.notEqual(r.status, 0);
});

test('strings: invalid UTF-8 in a source file is rejected with KRY1004', () => {
  const dir = tmpdir('krypton-str-utf8-');
  const file = path.join(dir, 'bad.kr');
  fs.writeFileSync(file, Buffer.from([0x73, 0x61, 0x79, 0x20, 0x22, 0xff, 0x22, 0x3b, 0x0a]));
  const r = spawnSync('node', [CLI, 'run', file], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /KRY1004/);
});

test('strings: C backend uses kr_string and kr_str_concat (no strlen/strcmp string model)', () => {
  const c = kr.emitC(parse('let s: string = "a" + "b"; say s; say len(s);'));
  assert.match(c, /typedef struct \{ const char \*ptr; size_t len; int owned; \} kr_string;/);
  assert.match(c, /kr_str_concat\(/);
  assert.doesNotMatch(c, /\(long long\)strlen\(/);
  assert.doesNotMatch(c, /strcmp\(/);
});

test('strings: LLVM IR uses %kr_string and @kr_str_concat (no strcmp)', () => {
  const ir = kr.emitLLVM(parse('let s: string = "a" + "b"; say s; say len(s);'));
  assert.match(ir, /%kr_string = type \{ ptr, i64, i1 \}/);
  assert.match(ir, /define %kr_string @kr_str_concat\(/);
  assert.match(ir, /call i64 @fwrite\(/);
  assert.doesNotMatch(ir, /@strcmp\(/);
});

test('strings: AddressSanitizer-clean native run (concat, NUL, slice, index)', { skip: !HAS_ASAN && 'cc -fsanitize=address not available' }, () => {
  const src = `
let s: string = "a${BS}0b";
let t: string = s + "hé" + s;
say t;
say slice(t, 1, 4);
say t[0];
say chars(t);
`;
  const exe = buildC(src, ['-fsanitize=address', '-g']);
  // Leak detection is off because concatenation buffers are not freed
  // yet (documented v0.5.1 limitation); ASan/UBSan still catch
  // use-after-free, overflows, and invalid accesses.
  const r = runExe(exe, { env: { ...process.env, ASAN_OPTIONS: 'detect_leaks=0' } });
  assert.equal(r.status, 0, r.stderr.toString('utf8'));
  assert.doesNotMatch(r.stderr.toString('utf8'), /AddressSanitizer/);
  assert.deepEqual(r.stdout, interpBytes(src));
});

test('strings: examples/strings.kr runs identically via CLI and interpreter', () => {
  const example = fs.readFileSync(path.join(ROOT, 'examples', 'strings.kr'), 'utf8');
  const cli = spawnSync('node', [CLI, 'run', path.join(ROOT, 'examples', 'strings.kr')], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), runLines(example).join('\n'));
});
