# Changelog

## Unreleased — Stages 2–6b: KIR, destruction, generics, KIR-based codegen, drop flags, methods

Stages 2–6a of the compiler programme. Additive over 0.5.1: existing
programs keep their meaning; previously leaked native string
allocations are now freed deterministically.

- **Stage 6b — methods (OOP) and built-in array/string methods**:
  `impl Type { fn m(self) ... fn n(&self) ... fn o(&mut self) ...
  fn new(...) -> Type { ... } }` declares methods and associated
  functions on structs and enums (generic impls `impl Pair<T>`
  included). The checker desugars every method call to a plain call
  of a synthesized `Type__name` function — receiver move/borrow/
  reborrow per receiver kind, chaining via `&mut Self` returns
  hand-checked — so the interpreter, KIR, and both native backends
  execute ordinary calls with no method awareness. Errors: KRY3022
  unknown method (lists available methods; distinguishes associated
  vs instance forms), KRY3017 duplicate method, KRY3002/KRY3003 impl
  misuse. Built-in array methods on `[T; N]`: `len`, `is_empty`,
  `contains`, `index_of`, `count`, `first`/`last` (→ `Option<T>`),
  `sum`, `min`/`max` (→ `Option<T>`), `reverse`, `join`
  (`[string; N]`), `fill` (Copy elements), `swap`, `sort`, and the
  invented `rotate(k)` (left rotation, negative `k` normalized);
  string methods `len()`/`is_empty()`. Formatter support, plus a
  fix for a pre-existing KIR bug where exhaustive all-returning
  `match`es failed verification. Tests: `tests/methods.test.cjs`
  (21 tests, incl. native C/LLVM conformance).

- **Stage 6a — runtime drop flags + release optimisation through KIR**:
  a value consumed on only some control paths no longer leaks
  anywhere. Every droppable KIR slot carries a boolean ownership
  flag (`<slot>$flag`); binding a value sets it, moving/destroying
  clears it, and scope-exit, overwrite, and pre-`ret` drops are
  guarded by it, so destruction is exact (and idempotent) on every
  path. The interpreter mirrors this dynamically (`applyMovedAfter`
  destroys still-owned values at branch merges instead of
  tombstoning them). `--opt release` now also runs the KIR
  optimiser (constant folding/CSE/DCE, re-verified — KRY0002 if the
  optimiser ever produced invalid IR) before C/LLVM generation in
  `build`, `emit-c`, and `emit-llvm`, not just `emit-kir`; Clang
  `-O2` still applies at build time. Remaining destruction gaps:
  channels/spawn packs natively and nested-expression temporaries.
  Tests: `tests/stage6a.test.cjs` (incl. ASan/LSan leak checks).

- **Stage 5 — backends consume KIR**: `emitC` and `emitLLVM` now
  generate from the verified KIR module (`src/kirC.ts`,
  `src/kirLLVM.ts`; `emitCFromKir`/`emitLLVMFromKir` exported)
  instead of walking the AST. KIR lowering emits `checkrange`
  builtins at conversions into refined types, so range checks
  live in the IR and both backends implement them from it. The
  AST-based generators were retained dormant during the
  transition and deleted after CI's native LLVM execution
  confirmed the KIR emitter (which also caught and fixed a
  by-value `kr_string` ABI mismatch for sha256; the LLVM backend
  now calls the pointer-form `kr_sha256_hex_p`). Tests:
  `tests/stage5.test.cjs`.

- **Generics** (`fn id<T>(x: T) -> T`, `struct Pair<T> { ... }`):
  type parameters on functions and structs, explicit
  (`id<i64>(42)`, `Pair<i64> { ... }`) or inferred type arguments.
  The checker monomorphizes: each concrete instantiation becomes
  an ordinary synthesized declaration, so the interpreter, KIR,
  C, and LLVM all execute the same cloned shape.
- **`Option<T>` / `Result<T, E>`**: built-in generic containers
  with `some`/`none`/`ok`/`err` constructors (rewritten by the
  checker to synthesized constructor calls), `isSome`/`isNone`/
  `isOk`/`isErr` predicates (borrow), and `unwrapOr` (consumes the
  container and the fallback). `.tag` is `1` for `some`/`ok`, `0`
  otherwise; payload fields are `.value` (Option) and `.ok`/`.err`
  (Result).
- **Refinement-lite**: bounded integer types `i64[lo,hi]` usable in
  declarations, parameters, returns, and struct fields. Literal
  violations are compile errors (KRY4016); other conversions are
  range-checked at run time at conversion points (interpreter
  KRY5008; native code aborts with the same message). Storage is
  `i64` everywhere, including KIR.
- **Capabilities**: `fn f(...) needs { io, hash } { ... }` declares
  what a function may use. `say` needs `io`, `sha256` needs
  `hash`, `spawn`/channels need `thread`; enforcement is transitive
  through calls (KRY6001). Unknown names are KRY6003. The CLI flag
  `--capabilities io,hash` (empty = none) additionally restricts
  the granted profile (KRY6002). Functions without a `needs`
  clause are unchecked (legacy behaviour).
- Tests: `tests/generics.test.cjs` (27 tests; LLVM-native skipped
  without Clang). Full suite: 254 tests, 250 pass, 0 fail,
  4 skipped locally.

- **Typed IR (KIR)**: `lowerToKir` / `verifyKir` / `optimizeKir` /
  `printKir` in `src/kir.ts` (`KIR_VERSION=1`, slot memory + SSA
  temporaries, ownership `access` annotations, a block-local
  verifier, and a release optimiser with constant folding/CSE/DCE).
  `emitC`/`emitLLVM` are gated on verified KIR (KRY0002);
  `krypton emit-kir [--opt release]` dumps the IR. Native emitters
  still generate from the AST — KIR is the verified contract they
  are being moved onto.
- **Deterministic destruction**: owning values (strings, and
  structs/arrays transitively containing them) are destroyed exactly
  once — at scope exit, on overwrite, on transfer to a
  callee/caller/container, and by an explicit `drop(x)` built-in.
  Strings carry an `owned` flag in both native backends (literals
  `owned=0`; concatenation/index/slice/SHA-256 results `owned=1`);
  `s[i]`/`slice` now allocate copies instead of views so a source
  dropped afterwards cannot dangle. Destroying a Copy value, a
  reference, or `void` with `drop()` is KRY4015; use-after-drop/move
  remains KRY4001.
- **Branch semantics**: consumption is flow-sensitive. A value
  consumed on some but not all falling-through paths is destroyed
  exactly once on every path (Stage 6a runtime drop flags, above).
  The checker still forbids *using* a value afterwards if it was
  moved on any path, even though destruction is exact.
- **Observability**: `interpretWithStats()` reports the number of
  heap values destroyed (`tests/destruction.test.cjs`); the KIR
  verifier enforces exactly-once drops statically. Transient
  subexpression temporaries (e.g. `slice(...)` nested inside
  `len(...)`) are not yet destroyed in native code — a documented
  remaining limitation; statement-level temporaries are.
- **Known remaining leaks**: channels and spawn argument packs are
  still never freed natively.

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
