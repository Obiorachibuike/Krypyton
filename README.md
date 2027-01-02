# Krypton

A statically typed, compiled, general-purpose programming language in
early development (currently **v0.5.1**), aimed at systems programming,
backend services, blockchain engineering, and defensive security
tooling. The TypeScript front end compiles Krypton programs to native
executables through LLVM IR (Clang) or generated C11 (any C compiler);
compiled programs do not need Node.js. One language, every computing
environment: hosted systems today, embedded/WebAssembly/AI profiles
designed in (see the Master Blueprint) — same language, several
execution profiles, never separate dialects.

> **Honest status:** Krypton is a working vertical slice, not yet a
> production language. It has functions, structs, enums with `match`,
> control flow, a static type checker with ownership *and* borrowing
> (compile-time rejection of conflicting borrows, use-after-move,
> dangling references, and cross-thread references), fixed-size
> arrays with bounds-checked indexing, generics by monomorphization
> with built-in `Option`/`Result`, refinement-lite bounded integers,
> `needs { ... }` capability declarations, methods via `impl` blocks
on structs and enums (value/`&self`/`&mut self` receivers, associated
functions like `Person.new(...)`, generic impls) plus built-in array
methods (`sort`, `rotate`, `join`, `sum`, `contains`, …) and string
`len`/`is_empty`, file modules
> (`import`), an interpreter, two native backends (C verified with GCC
> in the development sandbox including thread-based concurrency; LLVM
> verified natively in CI for both v0.2 and v0.3), minimal/standard
> runtime profiles, a small standard library
> of built-ins (including SHA-256 and channels), a local-path package
> manager, an LSP server, and CLI tooling for check/run/build/test/
> fmt/lint/new/add/remove/update/audit/lsp. Closures,
> dynamic collections, networking, a package registry,
> blockchain nodes, smart-contract compilation, and the Cranelift
> backend are **planned, not implemented** (concurrency on the LLVM
> backend is rejected with KRY3102 for now). See
> [IMPLEMENTATION-STATUS.md](IMPLEMENTATION-STATUS.md) for the verified
> state of every component.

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

## Website & documentation

A React + Vite website (smooth client-side navigation between the
landing page and the full illustrated documentation — variables,
functions, types, ownership, generics, concurrency, CLI, backends,
with runnable examples) lives in [`website/`](website/src/App.jsx):

- Landing page: route `/` (`website/src/pages/Landing.jsx`)
- Documentation: route `/docs` (`website/src/pages/Docs.jsx`)

Preview locally:

```bash
cd website
npm install
npm run dev        # http://localhost:5173/  (docs at /docs)
npm run build      # production build into website/dist/
```

Deployed builds rewrite all paths to `index.html` (see
`website/vercel.json`), so `/` and `/docs` both work on any SPA host.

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
annotations (`i64`, `f64`, `string`, `bool`, struct/enum names,
references `&T`/`&mut T`, `chan<T>`, `task`; legacy `number` is still
accepted in `let` annotations), top-level `fn`/`struct`/`enum` declarations with calls and recursion,
`impl` method blocks (`fn m(&self)`, `fn n(&mut self)`, associated
functions) and method calls `value.method(args)` on structs, enums,
arrays, and strings, `if`/`else`, `while`,
assignment and compound assignment to places (variables, fields,
`*r`), `match` over enums, comparisons and short-circuit logical
operators, explicit casts `i64(x)`/`f64(x)`, the `say` output
statement, `import "file.kr";` modules, and concurrency via
`spawn` + typed channels (`send`/`recv`/`dup`/`join`). Strings,
`&mut` references, channels, and task handles are move-only;
`i64`, `f64`, `bool`, enums, shared references, and all-Copy structs
are Copy. See [LANGUAGE-SPEC.md](LANGUAGE-SPEC.md),
[TYPE-SYSTEM.md](TYPE-SYSTEM.md), and
[OWNERSHIP-AND-BORROWING.md](OWNERSHIP-AND-BORROWING.md). Runnable
demos: `examples/borrowing.kr`, `examples/concurrency.kr`,
`examples/modules/main.kr`.

## History and compatibility

Krypton began as **ChibuScript**. Its original v0.1 snapshot
(`ChibuScript-v0.1.zip`) was fully extracted into this repository and
then deleted at the maintainer's request; it remains recoverable from
git history (commit `d6bfd77`). v0.2 keeps compatibility where it
is sensible: `.cbs` source files still run, the old exported names
(`ChibuError`, the `compile`/`tokenize`/`Parser`/`interpret`/
`emitLLVM`/`checkProgram` API) still work, and the original test suite
still passes. New code should use the `.kr` extension and the
`KryptonError` name. v0.3 is additive: the v0.2 language subset keeps
its meaning, and new syntax (`struct`/`enum`/`match`, `&`/`&mut`/`*`,
`import`, `spawn`, `chan<T>`) is available on top of it. v0.4 adds
fixed-size arrays (`[T; N]`, literals, checked indexing) on top of
that, again additively. v0.5.1 makes strings a proper length-aware
UTF-8 runtime type in every engine — concatenation (`+`/`+=`),
code-point indexing/slicing, `chars`, and embedded NUL bytes — still
additively. The unreleased Stage 2–4 work adds a typed IR (KIR) with a
verifier gating both native backends, deterministic destruction of
owning values, generics/`Option`/`Result`, refined integers
(`i64[lo,hi]`), and capability declarations — still additively (see
CHANGELOG.md).

## Documentation

- [MASTER-BLUEPRINT.md](MASTER-BLUEPRINT.md) — vision, architecture, and ecosystem roadmap (start here)
- [EMBEDDED.md](EMBEDDED.md) — embedded/bare-metal target design: execution profiles, architectures, staged milestones
- [LANGUAGE-SPEC.md](LANGUAGE-SPEC.md) — grammar and semantics (v0.5.1)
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

## Verification snapshot (2026-12-31, v0.3)

- `npm test` in the development sandbox: **175 passed, 1 skipped, 0
  failed** (176 total; the skipped test is the LLVM native-conformance
  run, because Clang is not installed in the sandbox). GitHub Actions
  (`.github/workflows/ci.yml`, which installs Clang) verifies the LLVM
  backend natively: v0.2 at commit `d787eb0` (run
  [53008822582](https://github.com/Obiorachibuike/Krypyton/actions/runs/53008822582))
  and v0.3 (run
  [53015039988](https://github.com/Obiorachibuike/Krypyton/actions/runs/53015039988))
  both concluded `success`, including native execution of the v0.3
  struct/enum/reference IR. The v0.4 array work (commit `235cdc6`)
  additionally passed run
  [53020363800](https://github.com/Obiorachibuike/Krypyton/actions/runs/53020363800),
  including the clang-built `tests/arrays.test.cjs` corpus.
- Native C-backend executables match the interpreter on the shared
  corpora in `tests/backends.test.cjs`, `tests/borrowing.test.cjs`,
  `tests/concurrency.test.cjs` (real pthreads; deterministic
  outputs by construction), and `tests/arrays.test.cjs` (v0.4
  fixed-size arrays, including the native out-of-bounds abort).
- Cross-language micro-benchmark (`node bench/benchmark.cjs 200000`,
  sandbox): interpreter ~138 ms (single in-process run) vs Krypton
  C-backend ~2.2 ms and hand-written C ~1.9 ms median wall time
  including process startup for a 200k-loop program. The harness also
  runs Rust (`rustc -O`) and Go (`go build`) equivalents and the LLVM
  backend when those toolchains exist; in the sandbox they are
  reported as skipped, and **no Rust/Go comparison is claimed** until
  run on a machine that has them.

Do not claim Rust-level memory safety or performance for Krypton:
deterministic destruction covers owned string/struct/array values
(runtime drop flags destroy conditionally consumed values exactly
once on every path), but channels and spawn packs still leak
natively (see OWNERSHIP-AND-BORROWING.md); and no comparative
Rust/C/Go benchmark has been run yet.
