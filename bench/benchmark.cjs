#!/usr/bin/env node
/*
 * Reproducible micro-benchmarks for the Krypton v0.2 toolchain.
 *
 * Compares, on identical source and input:
 *   1. the tree-walking interpreter (development tool), and
 *   2. a native executable built with the C backend (requires cc).
 *
 * No Rust/C++/Go comparison is attempted here because those toolchains
 * are not assumed to exist; claims about relative performance must not
 * be made from this script alone. See IMPLEMENTATION-STATUS.md.
 *
 * Usage: node bench/benchmark.cjs [iterations]
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kr = require('../dist/index.js');

const ITERATIONS = Number(process.argv[2] || 200000);

const SOURCE = `
let i: i64 = 0;
let total: i64 = 0;
while i < ${ITERATIONS} {
  total += i % 97;
  i += 1;
}
say total;
`;

function timeMs(fn) {
  const start = process.hrtime.bigint();
  const result = fn();
  const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
  return { result, elapsedMs: elapsed };
}

function main() {
  const program = new kr.Parser(kr.tokenize(SOURCE)).parse();
  const interp = timeMs(() => kr.interpret(program));
  console.log(`interpreter: ${interp.elapsedMs.toFixed(1)} ms for ${ITERATIONS} loop iterations (result ${interp.result.join(',')})`);

  if (spawnSync('cc', ['--version']).status !== 0) {
    console.log('native (C backend): skipped, cc not available');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-bench-'));
  const cFile = path.join(dir, 'bench.c');
  const exe = path.join(dir, 'bench');
  fs.writeFileSync(cFile, kr.emitC(program));
  const runtime = path.join(__dirname, '..', 'runtime', 'krypton_runtime.c');
  const build = spawnSync('cc', ['-O2', '-fwrapv', '-o', exe, cFile, runtime, '-lm'], { encoding: 'utf8' });
  if (build.status !== 0) { console.error(build.stderr); process.exit(1); }

  // Best of 5 runs to reduce noise; report the median too.
  const times = [];
  let output = '';
  for (let r = 0; r < 5; r++) {
    const runRes = timeMs(() => spawnSync(exe, [], { encoding: 'utf8' }));
    output = runRes.result.stdout;
    times.push(runRes.elapsedMs);
  }
  times.sort((a, b) => a - b);
  console.log(`native C backend: median ${times[2].toFixed(2)} ms, best ${times[0].toFixed(2)} ms (including process startup; result ${output.trim()})`);
  console.log(`note: interpreter/native ratio = ${(interp.elapsedMs / times[2]).toFixed(1)}x (process startup is included in the native number, so the true compute gap is larger)`);
}

main();
