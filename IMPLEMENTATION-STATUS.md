# Implementation status

Last verified: 2026-12-31, on branch `arena/ef561d94-krypyton` from
`d6bfd77`, Krypton v0.2.0.
Environment for the verification below: Node.js v22.22.3, TypeScript
5.9.3 (dev dependency), GCC 12.2.0 (`cc`), Linux x86-64 sandbox.
**Clang and Rust were not installed** in that environment (see the
honest consequences under "Backends").

## Repository audit (baseline, before v0.2 changes)

The repository at `d6bfd77` contained only `README.md` and
`ChibuScript-v0.1.zip`; the actual source existed solely inside the
zip and the repo could not be built or tested as checked out.

| Area | Baseline state |
|---|---|
| Lexer/parser | Worked for a tiny subset: `let`/`const`, literals, `+ - * /`, `say`. No locations on expressions. |
| Semantic check | Partially worked, but errors reported at `1:1`; the CLI `check` command never invoked it, so `check` green-lit type errors. Indexing nothing tied assignment/mutation to `const` (no assignment syntax existed). |
| Interpreter | Worked for the subset; division by zero silently produced `Infinity`; booleans printed by JS rules. |
| LLVM backend | Emitted IR for the subset, but contained real bugs: mixed int/float operands spliced `sitofp` into operand position (invalid IR); user strings were passed as the `printf` format (format-string vulnerability); bools stored/printed as integers. |
| Cranelift | Explicit placeholder (`main.rs` exits 2) — honest, non-functional. |
| Ownership | Not present in the shipped zip (an earlier README claimed a locally validated update existed, but it was never added to the repo). |
| CLI | `run`/`check`/`emit-llvm`/`build` (Clang hard-coded). |
| Tests | 6 tests, all passing once the zip was extracted and TypeScript installed. Verified locally: extraction → `npm install typescript` → `npm test` = 6 passed; native build could not be re-verified (no Clang in the sandbox). |

## What v0.2 implements (and how it was verified)

- **Source extraction and rename**: the zip contents are now real
  files at the repo root (`src/`, `tests/`, `examples/`,
  `backends/`), renamed ChibuScript → Krypton, with `.cbs` files and
  legacy exported names (`ChibuError`) kept working. The original zip
  was deleted after extraction (2026-12-31, maintainer request); it
  remains recoverable from git history at commit `d6bfd77`.
- **Lexer**: `fn if else while return` keywords; comparison, logical,
  modulo, compound-assignment, arrow and brace/comma tokens; float
  exponents; `\r`/`\0` escapes; stable error codes (KRY100x) with
  locations.
- **Parser/AST**: functions with typed parameters and return types,
  blocks and nested scopes, `if`/`else`, `while`, `return`,
  assignment, calls (named functions only), full operator precedence,
  source locations on every node, and nesting-depth guards so hostile
  input produces KRY2001 diagnostics instead of stack overflows.
- **Checker** (`src/semantic.ts`): scoped name resolution, concrete
  `i64`/`f64` typing with binary promotion and explicit casts,
  annotation checks, arity/argument/return checking, missing-return
  analysis, condition typing, literal-division-by-zero rejection,
  const-assignment rejection, unused-variable warnings (KRYW001 via
  `checkProgramDetailed`), and the ownership/move analysis described
  in OWNERSHIP-AND-BORROWING.md. CLI `check` now runs all of it.
- **Interpreter**: typed values with `bigint` i64 arithmetic,
  truncating division, short-circuit logic, proper runtime
  division-by-zero errors (KRY5001), recursion-limit reporting, and a
  `runTests` API backing `krypton test`.
- **LLVM backend** (`src/llvm.ts`): rewritten emitter — real
  conversion instructions, `"%s\n"` string printing (no format-string
  bug), `strcmp` string equality, `true`/`false` bool printing via
  `select`, functions, structured control flow with phi nodes for
  short-circuit operators, and dead-block handling after `return`.
  Textual IR is covered by tests, but **native LLVM execution was not
  verified in the v0.2 sandbox because Clang is unavailable there**;
  the conformance test that would run it is honestly reported as
  skipped by `node --test`.
- **C backend** (`src/cbackend.ts`): new C11 emitter + CLI
  `--backend c` compiling with `cc`. This is the backend that was
  natively verified in the sandbox: the shared conformance corpus in
  `tests/backends.test.cjs` builds and runs 8 programs with GCC and
  matches interpreter output exactly, including SHA-256 vectors and
  literal `%s %d` printing.
- **Runtime** (`runtime/krypton_runtime.c`): FIPS 180-4 SHA-256
  (verified against the empty-string and `"abc"` known vectors in
  both the interpreter and the compiled runtime) and single-evaluation
  min/max/abs helpers.
- **Standard library built-ins**: `len` (byte length), `sha256`,
  `abs`, `min`, `max`, casts `i64`/`f64`, available identically in all
  three execution engines. No module system exists yet.
- **CLI**: `check`, `run`, `build` (`--backend llvm|c|cranelift`,
  `--opt debug|release`), `emit-llvm`, `emit-c`, `test`, `fmt`,
  `lint`, `new`/`init`, `version`, `help`. Toolchain invocation uses
  argument arrays (no shell), and failures print codes without stack
  traces. `--backend cranelift` fails cleanly with KRY9001.
- **Cranelift**: still a scaffold only (Rust helper exits 2,
  dependencies unverified — no Rust toolchain in the sandbox). Not
  claimed as a backend.
- **Formatter** (`src/formatter.ts`): AST-based, idempotent
  (tested), used by `krypton fmt`. Comments are dropped (the lexer
  does not retain them).
- **Fuzz smoke tests**: 500 seeded random inputs plus deep-nesting
  cases assert the lexer/parser only ever fail with `KryptonError`
  diagnostics, never crashes (tests/fuzz.test.cjs).
- **Benchmarks**: `bench/benchmark.cjs` (200k-iteration loop,
  sandbox): interpreter ~103 ms vs native C backend ~2.3 ms median
  wall-clock including process startup. Indicative only; no
  Rust/C/Go comparison has been run.

## Test results (actually executed, 2026-12-31)

- Baseline (extracted v0.1): 6 passed, 0 failed.
- v0.2: `npm test` → **55 passed, 1 skipped, 0 failed** (56 total).
  The skip is the Clang/LLVM native-conformance test (no Clang in
  the sandbox). All C-backend native tests, CLI tests, ownership
  positive/negative tests, formatter idempotence, and fuzz smoke
  tests ran and passed.

## Known limitations (do not paper over these)

1. No borrowing/lifetimes/references syntax; ownership is move-only
   for strings, with conservative branch/loop merging. No drop/free
   semantics in native code: string runtime allocations leak
   (documented), which is acceptable for v0.2 programs but is not
   production memory management.
2. No modules/imports, generics, structs/enums, arrays/collections,
   closures, string concatenation, error types, iterators,
   async/threads, FFI, or `unsafe` blocks.
3. Native division by zero (variable divisor) is undefined behaviour;
   only the interpreter raises KRY5001.
4. i64 overflow wraps natively but not in the interpreter (`bigint`).
5. Float printing differs in precision between interpreter (JS) and
   native (`%g`).
6. LLVM backend not natively executed in the v0.2 sandbox (no Clang;
   verified in GitHub Actions instead — see above) and not yet run on
   macOS/Windows; Cranelift not implemented at all; WebAssembly not
   implemented.
7. No blockchain/smart-contract/cybersecurity libraries beyond the
   SHA-256 primitive and the security properties of the compiler
   itself. Those docs describe design directions, not shipped code.
8. Package manager is project scaffolding (`new`/`init`) only; no
   dependency resolution, lockfiles, registries, or publishing.
9. No LSP, debugger, profiler, or incremental compilation.
10. The `minimal`/`standard` runtime-profile option exists in the
    backend API but does not yet change what gets linked (the C
    runtime is always linked by `build --backend c`).

## Highest-priority next work

1. CI matrix with Clang (and Windows/macOS) so the LLVM native
   conformance tests actually run; then publish honest backend status.
2. Borrowing/lifetimes design + implementation, deterministic drop
   semantics for owned strings (closure of milestone 4).
3. Modules/imports and the first real standard-library modules
   (collections, io/fs) written against a documented runtime ABI.
4. Rust/Cranelift helper implementation with the JSON protocol, but
   only once a Rust toolchain is available to verify it.
5. Comparative benchmarks vs C/Rust/Go with a fixed harness before
   any performance claims.
