# Changelog

## 0.5.1 — 2026-12-31

String runtime and memory-safety foundation. Additive over 0.4.0 —
existing programs keep their behaviour; two previously rejected
forms (`\0`/raw NUL in literals) become legal, and two former
obsolete test assertions were updated to the new model.

- **Length-aware strings in every engine**: strings are UTF-8 byte
  sequences with an explicit length (C `kr_string { ptr, len }`,
  LLVM `%kr_string { ptr, i64 }`), never NUL-terminated C strings.
  Embedded NULs (`\0` escape or raw byte) are preserved by printing
  (length-based `fwrite`), equality (length + `memcmp`), and
  `sha256` (hashes exactly the byte length).
- **New string operations**: concatenation `s + t` and `s += t`
  (operands borrowed), code-point indexing `s[i]`, `slice(s, a[, b])`,
  and `chars(s)` (code-point count). `len(s)` remains the byte
  length. Out-of-range indices/bounds: KRY5007 in the interpreter,
  abort natively. String elements are immutable (writing `s[i]` is
  KRY4013).
- **Strict source decoding**: files that are not valid UTF-8 are
  rejected with KRY1004 instead of being read lossily.
- **Memory**: concatenation allocates a fresh buffer; buffers are
  not freed yet (documented limitation — deterministic drop/free is
  a later milestone). Move/borrow checking covers the new
  operations; the ASAN/UBSan string run is clean.
- Tests: `tests/strings.test.cjs` (21 passing, 1 LLVM-native skip
  locally) and the full suite at 196 passed / 0 failed / 2 skipped.

## 0.4.0 — 2026-12-31

The complete-language milestone's first shipped piece: fixed-size
arrays through every backend. Additive over 0.3.0 — v0.3 programs
keep their meaning.

- **Fixed-size arrays `[T; N]`**: array types in annotations,
  parameters, returns, and struct fields; array literals
  `[a, b, c]` (single element type, KRY3004; empty literal KRY3031);
  indexing `arr[i]` with `i64` indices (KRY3002/KRY3004); element
  assignment, field access on elements, and `&`/`&mut` borrows of
  elements as places. Lengths must satisfy `1 ≤ N ≤ 1000000` with a
  non-`void` element type (KRY3031), and recursive-through-array
  structs are rejected as infinitely sized (KRY3020). Arrays nest
  (`[[i64; 2]; 2]`). `len(array)` returns the fixed length.
- **Bounds checking everywhere**: every indexing operation is
  checked — KRY5006 in the interpreter, an abort natively (C prints
  `Krypton runtime error: array index out of bounds` and calls
  `abort()`; LLVM branches to `call void @abort()`). Documented as
  the one mechanism divergence in BACKENDS.md.
- **Ownership**: arrays are Copy iff their element type is Copy;
  whole arrays move/copy as values; moving a non-Copy element out
  of an array is KRY4011 (same rule as struct fields).
- **Backends**: the interpreter stores arrays as typed element
  lists with reference containers for element borrows; LLVM lowers
  `[T; N]` to `[N x T]` with bounds-checked GEPs; C wraps arrays in
  generated `kr_arr_<elem>_<N>` structs (emitted in dependency
  order) so they pass/return by value instead of decaying. The
  formatter round-trips the new syntax. `make()[i]` / `make().x[i]`
  call-result postfix chains now parse in any order (parser fix).
- **Tests/docs**: `tests/arrays.test.cjs` (21 tests: all-engine
  conformance, IR/C shape, rejections, native abort),
  `examples/arrays.kr`, and spec/error-code updates (KRY3031,
  KRY5006).
- **Explicitly not in 0.4.0 yet** (queued behind arrays, do not
  assume them): generics, user error handling (`Result`-style),
  length-aware strings, and the typed-IR (KIR) refactor.

## 0.3.0 — 2026-12-31

The ownership/borrowing release: Krypton now rejects unsafe memory
operations at compile time, and grows structs/enums/modules,
runtime profiles, native concurrency, a package manager, and editor
tooling. Additive over 0.2.0 — v0.2 programs keep their meaning.

- **Borrowing ownership engine** (`src/semantic.ts`): `&place` /
  `&mut place` borrowing with non-lexical (last-use) regions and
  place-based targets (variables, fields, `*r`). The checker
  rejects conflicting borrows (KRY4002/KRY4003), move/assign/read
  while borrowed (KRY4004–KRY4006), writes through shared
  references (KRY4007), use of moved `&mut` (KRY4008), `&mut` of
  `const` (KRY4009), dangling returns (KRY4010), field moves
  (KRY4011), and invalid targets (KRY4013). Copy = scalars, enums,
  shared refs, all-Copy structs; `string`, `&mut`, `chan`, `task`,
  non-Copy structs are move-only. Documented in
  OWNERSHIP-AND-BORROWING.md with valid/invalid examples.
- **Structs, enums, `match`**: record declarations and literals,
  field access/assignment, unit enums, exhaustive `match`
  (KRY3021–KRY3028). Implemented in the interpreter, LLVM
  (GEP places), and C backends.
- **Modules**: `import "file.kr";` (`src/loader.ts`) merges
  declarations only, loads each file once, rejects cycles/missing
  files (KRY2005).
- **Runtime profiles**: `--runtime minimal|standard` (`--profile`
  alias) enforced in the checker across all engines. Minimal
  rejects `sha256` and concurrency (KRY3101) and links no runtime
  objects; standard links `runtime/krypton_runtime.c`.
- **Native concurrency**: `spawn f(args) -> task`, `chan<T>()`
  (`i64`/`f64`/`bool`), `send`/`recv`/`dup`/`join`. Arguments are
  transferred by value; references may not cross threads (KRY4014);
  spawned functions must return `void` (KRY3030). Interpreter:
  cooperative generator scheduler with deadlock detection
  (KRY5005). C backend: real pthreads. LLVM backend: loud KRY3102
  rejection for now.
- **Cranelift plan protocol**: `krypton emit-cranelift` emits the
  frozen `krypton-cranelift-plan-v1` JSON; the Rust helper
  validates the marker and exits 2. Building the helper needs a
  Rust toolchain/crates.io (absent in the dev sandbox), so this is
  explicitly **not** code generation yet (KRY9001 unchanged).
- **Package manager** (`src/package.ts`): `krypton.toml` +
  `krypton.lock`; `krypton add <path>` / `remove` / `update` /
  `audit` for **local path dependencies** (no registry yet).
- **LSP**: `krypton lsp` runs a stdio language server
  (diagnostics with KRY codes, hover, document symbols).
- **Benchmarks**: `bench/benchmark.cjs` is now cross-language
  (Krypton interpreter/C/LLVM vs C/Rust/Go, identical workload,
  result-verified medians). Sandbox: interpreter ~138 ms, Krypton-C
  ~2.2 ms, hand-C ~1.9 ms (200k iterations, incl. startup);
  LLVM/Rust/Go rows skipped there (no toolchains) — no comparative
  claim made.
- Correctness (external-audit follow-ups): interpreter `i64`
  arithmetic now wraps modulo 2^64 in lockstep with native code
  (was unbounded `bigint`, diverging on overflow); `\0` escape /
  embedded NUL in string literals rejected (KRY1003) instead of
  silently truncating under NUL-terminated native strings
  (length-aware strings planned). Definite-return analysis was
  audited, found already path-sensitive (`if`/`else`, `match`),
  and locked in with tests.
- Tests: 155 total (154 passed, 1 skipped without Clang). New
  suites: borrowing, modules, concurrency, profiles, LSP, package
  manager, correctness. The new tests caught and fixed a real
  checker bug (rebinding a reference variable mis-rejected as
  KRY4007).
- Examples: `examples/borrowing.kr`, `examples/concurrency.kr`,
  `examples/modules/`.

### Known limitations of 0.3.0

No drop/free (native allocations leak — moves are compile-time
discipline only), no generics/closures/collections/string
concatenation/reference struct fields, no LLVM-backend concurrency
(KRY3102), no Cranelift codegen (protocol + scaffold only), no
registry/publishing, no WASM/blockchain implementation. (The v0.3
LLVM structural changes were verified natively in CI run 53015039988;
the sandbox has no Clang.) See IMPLEMENTATION-STATUS.md.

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
