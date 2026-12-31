const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kr = require('../dist/index.js');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-mod-')); }
function write(dir, name, src) { fs.writeFileSync(path.join(dir, name), src); }
function cli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ROOT, ...opts });
}

test('modules: imported function is callable from the importing file', () => {
  const dir = tmpdir();
  write(dir, 'mathx.kr', `fn triple(n: i64) -> i64 { return n * 3; }\n`);
  write(dir, 'main.kr', `import "mathx.kr";\nsay triple(14);\n`);
  const program = kr.loadProgramFromFile(path.join(dir, 'main.kr'));
  assert.deepEqual(kr.interpret(program), ['42']);
});

test('modules: top-level statements of an imported file are NOT executed', () => {
  const dir = tmpdir();
  write(dir, 'lib.kr', `say "side effect";\nfn seven() -> i64 { return 7; }\n`);
  write(dir, 'main.kr', `import "lib.kr";\nsay seven();\n`);
  const program = kr.loadProgramFromFile(path.join(dir, 'main.kr'));
  assert.deepEqual(kr.interpret(program), ['7']);
});

test('modules: diamond imports load the shared file once (no duplicate declarations)', () => {
  const dir = tmpdir();
  write(dir, 'base.kr', `fn base() -> i64 { return 1; }\n`);
  write(dir, 'left.kr', `import "base.kr";\nfn left() -> i64 { return base() + 10; }\n`);
  write(dir, 'right.kr', `import "base.kr";\nfn right() -> i64 { return base() + 100; }\n`);
  write(dir, 'main.kr', `import "left.kr";\nimport "right.kr";\nsay left() + right();\n`);
  const program = kr.loadProgramFromFile(path.join(dir, 'main.kr'));
  kr.checkProgram(program);
  assert.deepEqual(kr.interpret(program), ['112']);
});

test('modules: import cycle is rejected with KRY2005', () => {
  const dir = tmpdir();
  write(dir, 'a.kr', `import "b.kr";\nfn a() -> i64 { return 1; }\n`);
  write(dir, 'b.kr', `import "a.kr";\nfn b() -> i64 { return 2; }\n`);
  assert.throws(() => kr.loadProgramFromFile(path.join(dir, 'a.kr')), /KRY2005/);
});

test('modules: importing a missing file is rejected with KRY2005', () => {
  const dir = tmpdir();
  write(dir, 'main.kr', `import "nope.kr";\nsay 1;\n`);
  assert.throws(() => kr.loadProgramFromFile(path.join(dir, 'main.kr')), /KRY2005/);
});

test('modules: a missing root file is rejected with KRY2002', () => {
  assert.throws(() => kr.loadProgramFromFile(path.join(tmpdir(), 'gone.kr')), /KRY2002/);
});

test('modules: structs and enums from an imported file are usable', () => {
  const dir = tmpdir();
  write(dir, 'shapes.kr', `
struct Point { x: i64, y: i64 }
enum Dir { North, South, East, West }
fn origin() -> Point { return Point { x: 0, y: 0 }; }
`);
  write(dir, 'main.kr', `
import "shapes.kr";
let p: Point = origin();
let d: Dir = Dir.South;
match d {
  Dir.North => { say "N"; }
  Dir.South => { say "S"; }
  Dir.East => { say "E"; }
  Dir.West => { say "W"; }
}
say p.x + p.y;
`);
  const program = kr.loadProgramFromFile(path.join(dir, 'main.kr'));
  assert.deepEqual(kr.interpret(program), ['S', '0']);
});

test('modules: shipped examples/modules project runs via the CLI', () => {
  const res = cli(['run', 'examples/modules/main.kr']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), '42\ntrue');
});

test('modules: CLI check on a cross-file program passes; cycle fails through the CLI too', () => {
  const ok = cli(['check', 'examples/modules/main.kr']);
  assert.equal(ok.status, 0, ok.stderr);

  const dir = tmpdir();
  write(dir, 'a.kr', `import "b.kr";\nsay 1;\n`);
  write(dir, 'b.kr', `import "a.kr";\nsay 2;\n`);
  const bad = cli(['check', path.join(dir, 'a.kr')]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /KRY2005/);
});
