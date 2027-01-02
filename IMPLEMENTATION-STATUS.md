# Implementation status

Last verified: 2026-12-31, on the v0.5.1 branch (string runtime and
memory-safety foundation; builds on `main` at `9394672`, which merged
the ecosystem blueprint and embedded-target design docs, PR #3).
Environment for the verification below: Node.js v22.22.3, TypeScript
5.9.3 (dev dependency), GCC 12.2.0 (`cc`), Linux x86-64 sandbox.
**Clang, Rust, and Go were not installed** in that environment (see
the honest consequences under "Backends" and the v0.3 section).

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

## What v0.3 implements (and how it was verified)

- **Borrowing engine** (`src/semantic.ts`): `&place`/`&mut place`
  with place-based targets (variables, field chains, `*r`),
  non-lexical (last-use) borrow regions, and compile-time rejection
  of conflicting borrows/moves/writes with KRY4001–KRY4014 (shared
  vs mutable conflicts, assign/move/read while borrowed,
  write-through-shared, moved `&mut`, `&mut` of `const`, dangling
  returns, field moves, invalid targets). Copy = `i64`/`f64`/`bool`/
  enums/shared refs/all-Copy structs; `&mut`, `string`, `chan`,
  `task`, and non-Copy structs are move-only. Verified by
  `tests/borrowing.test.cjs` (accept cases, 14 reject cases with
  exact codes, interpreter == native-C parity). The tests caught
  one real bug passively shipped in the first cut: rebinding a
  reference *variable* was mis-rejected as a write through a shared
  reference (KRY4007); fixed and regression-tested.
- **Structs, enums, `match`**: declarations, struct literals, field
  access/assignment, exhaustiveness checking (KRY3021–KRY3028,
  `Enum._` wildcard accepted). Implemented in parser, checker,
  interpreter, LLVM (named struct types + GEP places) and C
  backends; covered by the borrowing/modules/concurrency suites and
  the textual LLVM tests.
- **Modules** (`src/loader.ts`): `import "path.kr";` merges another
  file's declarations (its top-level statements do not run), loads
  each file once (diamonds OK), and rejects cycles/missing files
  with KRY2005. Verified by `tests/modules.test.cjs` and
  `examples/modules/`.
- **Runtime profiles**: `--runtime minimal|standard` (`--profile`
  alias) enforced by the checker in every engine. Minimal rejects
  `sha256` and all concurrency constructs (KRY3101); minimal C
  output declares no runtime entry points and builds/runs without
  linking `runtime/krypton_runtime.c` (test-verified). Standard
  links the runtime (and pthreads for C builds).
- **Native concurrency**: `spawn f(args) -> task`, `chan<T>()`
  (`i64`/`f64`/`bool` only, KRY3029), `send`/`recv`/`dup`/`join`.
  The checker transfers by-value arguments (moved endpoints are
  unusable afterwards, KRY4001), requires a declared `void` target
  (KRY3030/KRY3006), and rejects references across threads
  (KRY4014). The interpreter runs tasks on a cooperative generator
  scheduler (deadlock → KRY5005 instead of hanging); the C backend
  compiles `spawn` to real pthreads with mutex/condvar channels
  (GCC-verified, deterministic outputs). The LLVM backend rejects
  concurrency with KRY3102 rather than emitting wrong IR.
  `tests/concurrency.test.cjs`: 23 tests.
- **Cranelift protocol (not codegen)**: `krypton emit-cranelift`
  emits the frozen `krypton-cranelift-plan-v1` JSON;
  `backends/cranelift-helper/` (Rust) validates the marker and
  exits 2. `build --backend cranelift` still fails with KRY9001.
  **Not claimed as a backend**: the sandbox has no `rustc` and no
  crates.io access, so the helper cannot be built here.
- **Package manager** (`src/package.ts`): `krypton.toml` manifest +
  `krypton.lock` lockfile; `add` (local path), `remove`, `update`,
  `audit` wired into the CLI. Honest scope: local path dependencies
  only — no registry, version solving, or publishing.
- **Editor tooling**: `src/lsp.ts` stdio language server
  (diagnostics with KRY codes, hover, document symbols), exercised
  over real JSON-RPC framing in `tests/lsp.test.cjs`.
- **Benchmarks**: `bench/benchmark.cjs` now runs one identical
  workload as interpreter, Krypton-C, Krypton-LLVM, hand-written C,
  Rust (`rustc -O`), and Go (`go build`), verifying identical
  results and reporting medians. Sandbox run (200k iterations):
  interpreter ~138 ms, Krypton C backend ~2.2 ms, hand C ~1.9 ms
  (median wall time incl. process startup); LLVM/Rust/Go rows
  reported as skipped (toolchains absent). **No comparative
  Rust/Go performance claim is made.**
- **Correctness fixes from the external audit**
  (`tests/correctness.test.cjs`): interpreter `i64` arithmetic now
  wraps modulo 2^64 identically to native code (previously unbounded
  `bigint` diverged on overflow); the `\0` string escape and raw
  embedded NULs are rejected (KRY1003) instead of silently
  truncating in NUL-terminated native code — full length-aware
  strings remained planned then and landed in v0.5.1. The audit's definite-return concern was
  checked and **not** reproduced (the analysis already requires
  both `if`/`else` branches and every `match` arm to return);
  path-sensitivity is now locked in by tests (while-only returns,
  falling match arms, nested blocks).

## What v0.4 implements so far (fixed-size arrays)

- **Arrays `[T; N]` end to end**: types in annotations, parameters,
  returns, and struct fields; literals with a single element type;
  indexing, element assignment, element borrows (`&mut arr[i]`),
  fields of elements, nested arrays, and `len(array)`. Checker:
  KRY3031 (length ∉ [1, 1000000], `void` element, empty literal),
  KRY3002/KRY3004 (non-array/non-`i64` index), KRY4011 (moving a
  non-Copy element out), KRY3020 extended through array elements.
- **Bounds checking in all engines**: interpreter KRY5006; C aborts
  via `kr_bounds_idx` with a stderr message; LLVM branches to
  `@abort()`. Verified interpreter-vs-C parity on the sandbox
  (identical stdout for the array corpus); LLVM emission verified
  by IR inspection locally, with native execution of the
  clang-built `tests/arrays.test.cjs` cases gated on CI's Clang.
- **Parser fix**: call/index/field postfixes now interleave in one
  loop, so `make()[i]` and `make().x[i]` parse (previously only a
  trailing call after the loop was accepted).
- **Not yet in v0.4** (queued after arrays): generics, user error
  handling (`Result`-style), length-aware strings, typed-IR (KIR)
  refactor. Nothing below claims them. (Length-aware strings landed
  in v0.5.1, below.)

## What v0.5.1 implements (string runtime and memory safety foundation)

- **One consistent, length-aware string model in every engine**:
  strings are UTF-8 byte sequences carried with an explicit byte
  length (interpreter string values; C `kr_string { ptr, len }`;
  LLVM `%kr_string { ptr, i64 }`). Embedded NUL bytes (`\0` or raw)
  are ordinary data: printing (`fwrite` with length), equality
  (length + `memcmp`), and `sha256` all operate on the full byte
  sequence. No engine treats a string as a NUL-terminated C string.
- **Operations**: `+`/`+=` concatenation (operands borrowed, fresh
  result buffer), `len` = byte length, `chars` = code-point count,
  `s[i]` and `slice(s, a[, b])` by code point. Out-of-range string
  indexing/slicing is KRY5007 in the interpreter and aborts natively;
  string elements are immutable places (KRY4013 on write/borrow).
  Source files with invalid UTF-8 are rejected with KRY1004.
- **Memory**: concatenation results are runtime allocations that are
  **not freed yet** (documented limitation; deterministic drop/free
  is a later milestone). The move/borrow checker guarantees no
  use-after-move, double-move, or dangling borrow through the new
  operations; the C run under AddressSanitizer/UBSan is clean
  (leak reporting disabled for the known unfreed buffers).
- **Verified**: `tests/strings.test.cjs` (21 passing, 1 LLVM-native
  skip locally when Clang is absent) plus the full suite at 196
  passed / 0 failed / 2 skipped (LLVM-native tests; see below).
  (The v0.5.1 "not freed yet" note above is superseded by Stage 3.)

## What Stage 2/3 implement (typed IR + deterministic destruction)

- **KIR** (`src/kir.ts`, `KIR_VERSION=1`): typed CFG IR with slot
  memory, SSA temporaries, ownership `access` annotations, a
  block-local verifier (`verifyKir`), a release optimiser
  (constant folding, CSE, DCE), and a text printer. Lowering emits
  `drop` instructions for deterministic destruction and the
  verifier enforces exactly-once. `emitC`/`emitLLVM` refuse
  unverified IR (KRY0002) but still generate from the AST today;
  `krypton emit-kir [--opt release]` dumps KIR.
- **Deterministic destruction**: checker `drop` built-in (KRY4015),
  interpreter tombstones + `interpretWithStats()` drop counts,
  C/LLVM `owned`-flagged strings with `kr_drop_string` (plus
  per-struct drop helpers) and copying `s[i]`/`slice`. Branch
  merges are static and identical in all engines (checker
  `movedAfter` annotations drive the interpreter; snapshot/merge
  discipline drives C/LLVM/KIR): consumed on some falling paths
  only ⇒ destroyed exactly once on every path (Stage 6a runtime
  drop flags; Stage 3 originally leaked on untaken paths).
  Channels/spawn packs still leak; nested-expression temporaries
  are a documented remaining native leak.
- **Verified (2026-12-31, this branch)**: `tests/kir.test.cjs`,
  `tests/destruction.test.cjs` (interpreter counts, checker
  KRY4001/KRY4015, KIR exactly-once incl. duplicated-drop rejection,
  C output + ASan-clean runs, LLVM IR shape); full suite 224
  passed / 0 failed / 3 skipped locally (LLVM-native tests; Clang
  absent locally, CI covers).
  Ad-hoc ASan probes (16 C cases + 6 branch cases) also clean.
- Stage 4 (generics/Option/Result/refinements/capabilities):
  `npm test` → **250 passed, 0 failed, 4 skipped** (254 total).
- Stage 5 (backends consume KIR): `npm test` → **255 passed,
  0 failed, 5 skipped** locally (no Clang in the sandbox; the 5
  skips are LLVM-native). With a real Clang on PATH: **260
  passed, 0 failed, 0 skipped**. CI on PR #4: **green**
  (native C + LLVM conformance included).
  Skips are the LLVM-native tests (no Clang in the sandbox; CI
  covers native execution). One pre-existing message assertion in
  `tests/language.test.cjs` was updated to the Stage 4
  assignability wording (same KRY3004 code/behaviour).

## What Stage 4 implements (generics, Option/Result, refinements, capabilities)

- **Generics by monomorphization**: type parameters on functions
  and structs, explicit or inferred type arguments. The checker
  clones each concrete instantiation into an ordinary declaration
  (`__kr_gen_<fn>__<args>`, `<Struct>__<args>`), so interpreter,
  KIR, C, and LLVM need no generic machinery — templates are
  skipped by every backend. Template bodies are checked once with
  `param:T` types; clones are re-checked concretely (a
  `param`-typed field/element move is permitted in the template
  and decided for real in the clone).
- **`Option<T>` / `Result<T, E>`**: synthesized structs (`tag` +
  payload fields) plus synthesized constructor functions
  (`__kr_some_...` etc.) appended to the program by the checker.
  `some`/`none`/`ok`/`err` never reach KIR as builtins;
  `isSome`/`isNone`/`isOk`/`isErr` borrow; `unwrapOr` consumes
  both arguments in every engine (checker transfers, interpreter
  `argTransfers`, C/LLVM move marking, KIR `consumeTemp`).
  Re-checking an already-monomorphized program (backends do this
  through the KIR gate) recovers payload registrations from the
  synthesized struct shapes, so checking is idempotent.
- **Refinement-lite**: `i64[lo,hi]` types with `i64` storage.
  Literals are range-checked at compile time (KRY4016);
  conversions of other values are checked at run time
  (interpreter KRY5008; C `kr_check_i64_range` and LLVM
  `@kr_check_i64_range` abort with the same diagnostic). KIR
  canonicalizes refined types to `i64` (the concrete backends,
  which generate from the AST, enforce the ranges).
- **Capabilities**: `needs { io, hash, thread, fs, net, time, env,
  rand }` clauses, enforced transitively in the checker
  (declared + direct builtin caps + callee effective sets;
  KRY6001), unknown names KRY6003, and an optional granted profile
  (`CheckOptions.capabilities`, CLI `--capabilities`) restricting
  effective capabilities (KRY6002). Functions without a clause
  are unchecked (legacy behaviour).
- **Verified (2026-12-31, this branch)**: `tests/generics.test.cjs`
  (27 tests: interpreter/checker behaviour, KIR verification +
  clone/ctor presence, formatter round-trip, CLI capability
  granting, native-C output parity incl. ASan-clean
  `Option<string>` payload destruction and the refined-range
  abort; LLVM native skipped locally — no Clang — with IR-shape
  assertions instead). Full suite: 254 tests, 250 passed,
  0 failed, 4 skipped.

## What Stage 5 implements (backends consume KIR)

- **C and LLVM code generation from verified KIR**: new modules
  `src/kirC.ts` (`emitCFromKir`) and `src/kirLLVM.ts`
  (`emitLLVMFromKir`). `emitC`/`emitLLVM` re-check, run the KIR
  gate, lower, and generate from the module. Same runtime
  conventions as the AST generators (kr_string triples, drop
  helpers, inline channel/spawn machinery in C; in-module string
  helpers in LLVM), so linking against
  `runtime/krypton_runtime.c` is unchanged. LLVM concurrency
  remains KRY3102.
- **Refinement checks in KIR**: lowering emits `checkrange`
  builtins (`constValue` = `"lo,hi"`, verifier-checked) at
  conversions into refined types — declarations, variable
  assignments (plain and compound), call/spawn arguments,
  returns, and struct-literal fields. Both backends implement
  `checkrange` via `kr_check_i64_range`. Array-literal elements
  into refined element types are not wrapped (checker literal
  checks still apply; interpreter behaviour unchanged).
- **Legacy generators deleted**: `emitCLegacy` and
  `emitLLVMLegacy` were retained unreferenced until CI's native
  LLVM execution confirmed the KIR emitter, then removed
  (`src/cbackend.ts` 1206 → 126 lines, `src/llvm.ts` 1488 → 18
  lines; shared runtime snippets kept). CI confirmation also
  caught two KIR-LLVM bugs local structural checks missed:
  types repeated on binary-op second operands, a duplicate
  `kr_check_i64_range` definition, and the by-value `kr_string`
  ABI mismatch for sha256 (now pointer-form `kr_sha256_hex_p`).
- **Verified (this branch)**: `tests/stage5.test.cjs` (6 tests:
  KIR checkrange presence/verifier acceptance, C+LLVM range
  helper emission and emitC==emitCFromKir agreement, in-module
  LLVM string helpers, KRY3102 parity, native-C output parity;
  LLVM-native skipped without Clang) plus a structural IR audit
  (label/SSA/call resolution over a feature corpus). Full suite
  green with both backends KIR-based; several IR-shape assertions
  in existing suites updated to KIR-emitter patterns (same
  contracts, new names).

## What Stage 6b implements (methods + built-in array/string methods)

- **Syntax** (`src/ast.ts`, `src/parser.ts`): contextual `impl`/`self`
  (no lexer keywords), `impl [TypeParams] Type [TypeParams] {
  fn name(receiver|params) [-> T] [needs {...}] block ... }` with
  receivers `self` / `&self` / `&mut self`, and a new `methodCall`
  AST node (`recv.name(args)`) produced by the postfix parser.
  Statements may be bare method calls; format prints impls in full.
- **Checker desugaring** (`src/semantic.ts`): `registerImpls()`
  synthesizes each method as a plain function `Type__name` whose
  first parameter is the receiver (idempotent across re-checks);
  per call site the checker inserts the receiver move/borrow/reborrow
  the receiver kind demands and rewrites `recv.name(args)` to a call.
  Generic impls monomorphize through the Stage 4 machinery; enums
  support `match self` under `&self`; chaining `c.inc().inc()` works
  through hand-checked `&*r` reborrows. Errors: KRY3022 (unknown
  method, listing available ones, with call-form hints and
  associated-vs-instance guidance), KRY3017 (duplicate method),
  KRY3002/KRY3003 (impl/type-parameter mismatches).
- **Built-in array methods** (`[T; N]`): concrete clones
  `__arr_<name>_<elem>_<n>` synthesized per call. Read:
  `len`/`is_empty`/`contains`/`index_of`/`count`/`first`/`last`
  (Option)/`sum`/`min`/`max` (Option)/`reverse`/`join` ([string; N]
  only). Mutating: `fill` (Copy elements only), `swap`, `sort`
  (i64/f64 selection sort), `rotate` (Stage 6b invention: left
  rotation, negative k normalized). String methods `len`/`is_empty`
  via `__str_` clones; literal receivers are KRY4013.
- **Adjacent bug fix**: exhaustive `match`es whose arms all return
  forced a live void merge in KIR, failing verification
  (`return type none does not match declared string`) — now the
  dead merge gets a self-loop terminator (`src/kir.ts`).
- **Verification**: `tests/methods.test.cjs` (21 tests: receiver
  kinds, chaining, generic impls, enum methods, field/method name
  sharing, desugaring shape via KIR dump, array/string methods,
  error codes, formatter round-trip, exhaustive-match regression)
  plus cross-engine probes where interpreter/C debug/C release/
  LLVM output agree byte-for-byte. Full suite: 291/291 pass,
  0 skipped (with Clang present).

## Test results (actually executed, 2026-12-31)

- Baseline (extracted v0.1): 6 passed, 0 failed.
- v0.2: `npm test` → **55 passed, 1 skipped, 0 failed** (56 total).
  The skip is the Clang/LLVM native-conformance test (no Clang in
  the sandbox). All C-backend native tests, CLI tests, ownership
  positive/negative tests, formatter idempotence, and fuzz smoke
  tests ran and passed.
- v0.3: `npm test` → **154 passed, 1 skipped, 0 failed** (155 total).
  The skip is again the Clang/LLVM native test (no Clang in the
  sandbox). In GitHub Actions (Clang installed) the suite passes in
  full, including native execution of the v0.3 struct/enum/reference
  LLVM lowering (first verified for v0.3 in run 53015039988). New
  suites: borrowing (incl. native-C parity), modules, concurrency
  (interpreter scheduling, checker rejects, native pthreads),
  profiles (incl. compiling minimal C without the runtime), LSP
  (real protocol), package manager (CLI flows in temp projects),
  correctness (i64 wrapping parity, definite-return paths, NUL
  rejection).
- v0.4 (arrays so far): `npm test` → **175 passed, 1 skipped, 0
  failed** (176 total), the skip again being local Clang absence.
- v0.5.1 (strings): `npm test` → **196 passed, 0 failed, 2 skipped**
  (198 total). The 2 skips are the Clang/LLVM-native tests (no Clang
  in the sandbox; LLVM string code is verified by IR assertions here
  and executed natively in CI). The suite includes
  `tests/strings.test.cjs` (21 passed, 1 skipped) and an
  ASAN/UBSan-clean native string run.
  New suite: `tests/arrays.test.cjs` (21 tests) covering
  all-engine conformance (interpreter = C locally; the LLVM native
  cases execute in CI where Clang is installed — run
  [53020363800](https://github.com/Obiorachibuike/Krypyton/actions/runs/53020363800)
  passed on `235cdc6`, including the clang-built array corpus),
  IR/C shape assertions, checker
  rejections (KRY3002/KRY3004/KRY3031/KRY4011),
  interpreter KRY5006, and the native C abort.

## Known limitations (do not paper over these)

1. **Destruction is mostly exact.** Owned string/struct/array values are
   destroyed deterministically in all engines (Stage 3), and Stage
   6a runtime drop flags destroy conditionally consumed values
   exactly once on every path. Still leaking: channels and spawn
   argument packs natively; transient subexpression temporaries
   nested inside larger expressions natively. No Rust-level
   memory-safety claim is made while these remain.
2. Borrowing is deliberately narrower than Rust's: no reference
   struct fields (KRY4012), no closures capturing borrows, no
   explicit lifetimes, no traits. Control-flow merging is
   conservative and may reject some valid programs.
3. No closures, dynamic collections beyond fixed-size arrays,
   string channels, traits, iterators, FFI/`unsafe`, WebAssembly,
   or embedded/bare-metal targets yet (embedded is designed —
   execution profiles, architectures, verified blocker inventory,
   staged milestones — in EMBEDDED.md; nothing embedded is
   implemented). Generics, `Option`/`Result`, refinement-lite,
   and `needs` capabilities landed in Stage 4 (above). Refinement
   checking is conversion-point only (no flow-sensitive narrowing
   of values inside the range).
4. Documented interpreter/native divergences: variable division by
   zero is UB natively (KRY5001 only in the interpreter) and
   `INT64_MIN / -1` wraps in the interpreter but traps natively;
   float printing precision differs (`%g` vs JS); interpreter
   deadlocks are KRY5005 while native builds block; native process
   exit does not wait for detached tasks; array out-of-bounds is
   KRY5006 in the interpreter but an abort natively (same visible
   effect: immediate termination). (i64 overflow itself is
   *not* a divergence any more: all engines wrap modulo 2^64.)
5. LLVM backend: concurrency rejected (KRY3102); native execution
   verified in CI on Ubuntu+Clang only — macOS/Windows are not in
   the CI matrix yet, and the sandbox itself has no Clang.
6. Cranelift is a protocol + scaffold only (no Rust toolchain or
   crates.io in the sandbox); no machine code is produced.
7. Package manager handles local path dependencies only: no
   registry, version solving, or publishing.
8. No blockchain/smart-contract/cybersecurity libraries beyond the
   SHA-256 primitive and the security properties of the compiler
   itself. Those docs describe design directions, not shipped code.
9. No debugger, profiler, or incremental compilation. The LSP covers
   diagnostics, hover, and document symbols only.

## Highest-priority next work

1. CI matrix expansion (Clang on macOS/Windows runners) beyond the
   current Ubuntu-only LLVM verification.
2. Drop/free (or arena) semantics for owned strings and channels —
   the prerequisite for any stronger memory-safety claim.
3. LLVM-backend concurrency (pthread lowering) to close KRY3102.
4. Dynamic collections + first real standard-library modules
   written against a documented runtime ABI; string channels.
   (Stage 5 — native code from KIR, including `checkrange`
   refinement checks in KIR — is done and CI-confirmed; see the
   Stage 5 section above. Next: release-mode optimisation
   through KIR.)
5. Rust Cranelift helper implementation in a Rust-equipped
   environment, conformance-tested against the shared corpus.
6. Comparative benchmarks vs Rust/Go on a machine with those
   toolchains before any performance claims.
