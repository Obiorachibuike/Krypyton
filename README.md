# Krypton

A statically typed, compiled, general-purpose programming language in
early development (currently **v0.2.0**), aimed at systems programming,
backend services, blockchain engineering, and defensive security
tooling. The TypeScript front end compiles Krypton programs to native
executables through LLVM IR (Clang) or generated C11 (any C compiler);
compiled programs do not need Node.js.

> **Honest status:** Krypton is a working vertical slice, not yet a
> production language. It has functions, control flow, a static type
> checker, an initial ownership (move) checker, an interpreter, two
> native backends (one verified with GCC in the development sandbox,
> LLVM codegen verified textually with native execution pending a
> Clang-equipped environment), a small standard library of built-ins
> (including SHA-256), and CLI tooling for check/run/build/test/fmt/
> lint/new. Borrowing/lifetimes, modules, generics, concurrency,
> networking, a package registry, blockchain nodes, smart-contract
> compilation, and the Cranelift backend are **planned, not
> implemented**. See [IMPLEMENTATION-STATUS.md](IMPLEMENTATION-STATUS.md)
> for the verified state of every component.

## Quick start

Requires Node.js 20+. TypeScript is installed as a dev dependency.
For native builds you also need Clang 17+ (`--backend llvm`, the
default) or any C11 compiler such as GCC (`--backend c`).

```bash
npm install
npm test                    # builds the compiler and runs the test suite
export PATH="$PWD/node_modules/.bin:$PATH"

node dist/cli.js run examples/hello.kr
node dist/cli.js check examples/functions.kr

# Native executable via generated C (works with GCC/Clang/cc):
node dist/cli.js build examples/functions.kr --backend c -o functions
./functions

# Native executable via LLVM IR (requires Clang):
node dist/cli.js build examples/functions.kr --backend llvm -o functions
./functions
```

## Example

```krypton
fn fib(n: i64) -> i64 {
  if n < 2 {
    return n;
  }
  return fib(n - 1) + fib(n - 2);
}

fn sum_to(limit: i64) -> i64 {
  let total: i64 = 0;
  let i: i64 = 1;
  while i <= limit {
    total += i;
    i += 1;
  }
  return total;
}

say fib(15);
say sum_to(100);
```

Language summary: `let`/`const` declarations with optional type
annotations (`i64`, `f64`, `string`, `bool`; legacy `number` is still
accepted in `let` annotations), top-level `fn` declarations with calls
and recursion, `if`/`else`, `while`, assignment and compound
assignment, comparisons and short-circuit logical operators, explicit
casts `i64(x)`/`f64(x)`, and the `say` output statement. Strings are
move-only owned values checked by the ownership analysis; `i64`,
`f64`, and `bool` are Copy types. See
[LANGUAGE-SPEC.md](LANGUAGE-SPEC.md) and [TYPE-SYSTEM.md](TYPE-SYSTEM.md).

## History and compatibility

Krypton began as **ChibuScript**. Its original v0.1 snapshot
(`ChibuScript-v0.1.zip`) was fully extracted into this repository and
then deleted at the maintainer's request; it remains recoverable from
git history (commit `d6bfd77`). v0.2 keeps compatibility where it
is sensible: `.cbs` source files still run, the old exported names
(`ChibuError`, the `compile`/`tokenize`/`Parser`/`interpret`/
`emitLLVM`/`checkProgram` API) still work, and the original test suite
still passes. New code should use the `.kr` extension and the
`KryptonError` name.

## Documentation

- [LANGUAGE-SPEC.md](LANGUAGE-SPEC.md) — grammar and semantics (v0.2)
- [IMPLEMENTATION-STATUS.md](IMPLEMENTATION-STATUS.md) — audited, verified state
- [ARCHITECTURE.md](ARCHITECTURE.md) · [TYPE-SYSTEM.md](TYPE-SYSTEM.md) ·
  [OWNERSHIP-AND-BORROWING.md](OWNERSHIP-AND-BORROWING.md)
- [BACKENDS.md](BACKENDS.md) · [STANDARD-LIBRARY.md](STANDARD-LIBRARY.md) ·
  [CLI-REFERENCE.md](CLI-REFERENCE.md) · [ERROR-CODES.md](ERROR-CODES.md)
- [BLOCKCHAIN-DEVELOPMENT.md](BLOCKCHAIN-DEVELOPMENT.md) ·
  [SMART-CONTRACTS.md](SMART-CONTRACTS.md) · [CYBERSECURITY.md](CYBERSECURITY.md) ·
  [SECURITY-POLICY.md](SECURITY-POLICY.md)
- [INSTALLATION.md](INSTALLATION.md) · [CONTRIBUTING.md](CONTRIBUTING.md) ·
  [CHANGELOG.md](CHANGELOG.md) · [ROADMAP.md](ROADMAP.md)

## Verification snapshot (2026-12-31)

- `npm test` in the development sandbox: **55 passed, 1 skipped, 0
  failed** (56 total; the skipped test is the LLVM native-conformance
  run, because Clang is not installed in the sandbox). In GitHub
  Actions (`.github/workflows/ci.yml`, which installs Clang) the same
  commit passes with the LLVM native test included — run
  [53008822582](https://github.com/Obiorachibuike/Krypyton/actions/runs/53008822582)
  at commit `d787eb0` concluded `success`.
- Native C-backend executables match the interpreter on the shared
  conformance corpus in `tests/backends.test.cjs`.
- Micro-benchmark (`node bench/benchmark.cjs 200000`): interpreter
  ~103 ms vs native C backend ~2.3 ms median wall time for a 200k-loop
  program in the sandbox. Indicative only; no Rust/C/Go comparison has
  been run yet, and none is claimed.

Do not claim Rust-level memory safety or performance for Krypton until
the borrow checker, drop semantics, and comparative benchmarks exist.
