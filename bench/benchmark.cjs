#!/usr/bin/env node
/*
 * Reproducible cross-language micro-benchmarks for Krypton v0.3.
 *
 * Runs ONE identical workload (a 200k-iteration modulo/accumulate
 * loop) as:
 *   - Krypton interpreter (in-process, for scale)
 *   - Krypton via the C backend (native)
 *   - Krypton via the LLVM backend (native, when clang exists)
 *   - equivalent hand-written C, Rust and Go programs (when the
 *     respective toolchains are installed)
 *
 * Toolchains that are not installed are reported as "skipped" — run
 * this script on a machine with `rustc`/`go`/`clang` to get the full
 * table. Native timings are median wall-clock of 5 runs including
 * process startup; all programs print the same result, which is
 * verified before timing is reported. No performance claim should be
 * made from numbers produced on a different machine than the
 * comparison languages.
 *
 * Usage: node bench/benchmark.cjs [iterations]
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kr = require('../dist/index.js');

const ITERATIONS = Number(process.argv[2] || 200000);
const RUNS = 5;

const KR_SOURCE = `
let i: i64 = 0;
let total: i64 = 0;
while i < ${ITERATIONS} {
  total += i % 97;
  i += 1;
}
say total;
`;

const C_SOURCE = `
#include <stdio.h>
int main(void) {
  long long i = 0;
  long long total = 0;
  while (i < ${ITERATIONS}) { total += i % 97; i += 1; }
  printf("%lld\\n", total);
  return 0;
}
`;

const RUST_SOURCE = `
fn main() {
    let mut i: i64 = 0;
    let mut total: i64 = 0;
    while i < ${ITERATIONS} { total += i % 97; i += 1; }
    println!("{}", total);
}
`;

const GO_SOURCE = `
package main

import "fmt"

func main() {
	var i int64 = 0
	var total int64 = 0
	for i < ${ITERATIONS} {
		total += i % 97
		i++
	}
	fmt.Println(total)
}
`;

function hasTool(cmd, args = ['--version']) {
  try {
    return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
}

function timeMedianMs(fn) {
  const times = [];
  let last;
  for (let r = 0; r < RUNS; r++) {
    const start = process.hrtime.bigint();
    last = fn();
    times.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  times.sort((a, b) => a - b);
  return { medianMs: times[Math.floor(times.length / 2)], result: last };
}

function buildAndRun(name, buildFn, expected) {
  if (!buildFn) {
    console.log(`${name}: skipped (toolchain not available)`);
    return;
  }
  const exe = buildFn();
  if (!exe) {
    console.log(`${name}: skipped (toolchain unavailable or build failed)`);
    return;
  }
  const { medianMs, result } = timeMedianMs(() => spawnSync(exe, [], { encoding: 'utf8' }));
  const out = (result.stdout || '').trim();
  const ok = out === expected;
  console.log(`${name}: median ${medianMs.toFixed(2)} ms over ${RUNS} runs (incl. process startup) result=${out} ${ok ? '' : 'MISMATCH!'}`);
}

function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-bench-'));
  const program = new kr.Parser(kr.tokenize(KR_SOURCE)).parse();

  const interpStart = process.hrtime.bigint();
  const interpOut = kr.interpret(program);
  const interpMs = Number(process.hrtime.bigint() - interpStart) / 1e6;
  const expected = interpOut[0];
  console.log(`iterations: ${ITERATIONS}`);
  console.log(`krypton interpreter: ${interpMs.toFixed(1)} ms (single in-process run) result=${expected}`);

  const runtimeC = path.join(__dirname, '..', 'runtime', 'krypton_runtime.c');

  buildAndRun('krypton (C backend)', () => {
    if (!hasTool('cc')) return null;
    const cFile = path.join(dir, 'bench_krypton.c');
    const exe = path.join(dir, 'bench_krypton');
    fs.writeFileSync(cFile, kr.emitC(program));
    const b = spawnSync('cc', ['-O2', '-fwrapv', '-o', exe, cFile, runtimeC, '-lm'], { encoding: 'utf8' });
    return b.status === 0 ? exe : null;
  }, expected);

  buildAndRun('krypton (LLVM backend)', () => {
    if (!hasTool('clang')) return null;
    const llFile = path.join(dir, 'bench_krypton.ll');
    const exe = path.join(dir, 'bench_krypton_llvm');
    fs.writeFileSync(llFile, kr.emitLLVM(program));
    const b = spawnSync('clang', ['-O2', '-o', exe, llFile, runtimeC, '-lm'], { encoding: 'utf8' });
    return b.status === 0 ? exe : null;
  }, expected);

  buildAndRun('C (gcc -O2)', () => {
    if (!hasTool('gcc')) return null;
    const cFile = path.join(dir, 'bench.c');
    const exe = path.join(dir, 'bench_c');
    fs.writeFileSync(cFile, C_SOURCE);
    const b = spawnSync('gcc', ['-O2', '-o', exe, cFile], { encoding: 'utf8' });
    return b.status === 0 ? exe : null;
  }, expected);

  buildAndRun('Rust (rustc -O)', () => {
    if (!hasTool('rustc')) return null;
    const rsFile = path.join(dir, 'bench.rs');
    const exe = path.join(dir, 'bench_rust');
    fs.writeFileSync(rsFile, RUST_SOURCE);
    const b = spawnSync('rustc', ['-O', '-o', exe, rsFile], { encoding: 'utf8' });
    return b.status === 0 ? exe : null;
  }, expected);

  buildAndRun('Go (go build)', () => {
    if (!hasTool('go')) return null;
    const goDir = path.join(dir, 'gobench');
    fs.mkdirSync(goDir);
    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module bench\n\ngo 1.21\n');
    fs.writeFileSync(path.join(goDir, 'main.go'), GO_SOURCE);
    const exe = path.join(goDir, 'bench_go');
    const b = spawnSync('go', ['build', '-o', exe, '.'], { cwd: goDir, encoding: 'utf8' });
    return b.status === 0 ? exe : null;
  }, expected);

  console.log('note: compare only rows produced on the same machine in the same run; process startup dominates at this size.');
}

main();
