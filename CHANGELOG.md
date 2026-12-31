# Changelog

## 0.2.0 — 2026-12-31

First release built from real sources in the repository (previously
the code existed only inside `ChibuScript-v0.1.zip`).

- Renamed ChibuScript → **Krypton** (`.kr` canonical; `.cbs` and the
  `ChibuError` alias kept working). Version 0.2.0.
- Language: top-level functions with typed parameters/returns and
  recursion; blocks and shadowing; `if`/`else`; `while`; assignment
  and compound assignment; comparisons, equality (including string
  contents), short-circuit `&&`/`||`, unary `-`/`!`, `%`; calls to
  named functions only; source locations on all AST nodes;
  parser nesting-depth guards.
- Types: concrete `i64`/`f64`/`string`/`bool`/`void` with inference
  and binary numeric promotion; explicit casts `i64(x)`/`f64(x)`;
  legacy `number` accepted only as a flexible `let` annotation.
- Checker: scoped resolution, return-path analysis, arity/type
  checks, literal division-by-zero rejection, const-assignment
  rejection, unused-variable warnings, and an ownership (move)
  analysis for strings with conservative branch/loop merging
  (KRY4001). `krypton check` now actually type-checks (bug fix).
- Interpreter: typed values with `bigint` i64 arithmetic, runtime
  division-by-zero errors, recursion-limit reporting.
- Backends: rewritten LLVM emitter (real conversions, no
  format-string vulnerability, `strcmp` equality, bool printing,
  phi-node short-circuiting) and a new verified **C11 backend**
  (`--backend c`). Cranelift remains explicitly unavailable
  (KRY9001; Rust scaffold updated and clearly marked unverified).
- Standard library built-ins: `len`, `sha256` (FIPS 180-4, shared C
  runtime + known-vector tests), `abs`, `min`, `max`, casts.
- CLI: `check`, `run`, `build` (`--backend`, `--opt`), `emit-llvm`,
  `emit-c`, `test`, `fmt`, `lint`, `new`/`init`, `version`, `help`;
  shell-free tool spawning; coded, stack-trace-free diagnostics.
- Tests: 56 total (55 passed, 1 skipped without Clang): language,
  ownership positive/negative, backend IR + native conformance
  corpus, CLI, formatter idempotence, seeded fuzz smoke tests.
- Benchmark script (`bench/benchmark.cjs`) with first sandbox
  numbers (interpreter vs native C); no cross-language claims.
- Documentation: full v0.2 set (spec, architecture, type system,
  ownership, backends, standard library, CLI, error codes,
  blockchain/smart-contract/cybersecurity design status,
  security policy, installation, contributing, roadmap).

### Known limitations of 0.2.0

No borrowing/lifetimes, modules, generics, collections, string
concatenation, concurrency, package management beyond scaffolding,
LSP/debugger, WASM/smart-contract target, or Cranelift codegen.
Native string allocations are not freed (no drop semantics yet),
variable division by zero is undefined behaviour natively, and the
LLVM backend was not natively executed in the development sandbox
(no Clang there; GitHub Actions run 53008822582 with Clang passed
instead). See IMPLEMENTATION-STATUS.md.

## 0.1.0 — historical (ChibuScript snapshot)

TypeScript lexer/parser for `let`/`const`/`say` with literals and
arithmetic, basic semantic checks, tree-walking interpreter, LLVM IR
emitter via Clang (`run`/`check`/`emit-llvm`/`build`), 6 tests. The
original snapshot zip was extracted into the project and subsequently
deleted (recoverable from git history, commit `d6bfd77`); its spec is
preserved as `docs/LANGUAGE-SPEC-v0.1.md`.
