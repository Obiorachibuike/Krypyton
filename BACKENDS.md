# Backends

Krypton v0.4 has two native backends behind one front end, plus an
explicitly unavailable third. All are exercised by the shared
conformance corpus in `tests/backends.test.cjs` (and
`tests/concurrency.test.cjs` for threads, `tests/arrays.test.cjs`
for fixed-size arrays):

| Backend | How | Toolchain needed | Verified natively? |
|---|---|---|---|
| LLVM (`--backend llvm`, default) | TypeScript emits textual LLVM IR (opaque pointers); CLI invokes `clang` to build the executable, linking `runtime/krypton_runtime.c` in the standard profile | Clang 17+ | **Yes, in CI**: the sandbox has no Clang (the native test is reported *skipped* there, not passed), but GitHub Actions installed Clang and concluded `success` for both v0.2 (run [53008822582](https://github.com/Obiorachibuike/Krypyton/actions/runs/53008822582)) and v0.3 (run [53015039988](https://github.com/Obiorachibuike/Krypyton/actions/runs/53015039988)), building and running the LLVM conformance corpus including the v0.3 struct/enum/reference lowering. Concurrency programs are rejected with KRY3102 (see below). macOS/Windows runners are not yet in the matrix. |
| C (`--backend c`) | TypeScript emits C11; CLI invokes `cc` (`$CC` respected) with `-fwrapv` and `-pthread`, linking the runtime in the standard profile | any C11 compiler | **Yes**: GCC 12.2 in the sandbox built and ran the conformance corpus and the concurrency corpus (channels, `spawn`/`join`) with output identical to the interpreter, including SHA-256 vectors. |
| Cranelift (`--backend cranelift`) | Rust helper consuming a JSON plan (`krypton emit-cranelift`) | Rust + Cranelift crates | **No**: the TS side emits the frozen `krypton-cranelift-plan-v1` document, but the Rust helper under `backends/cranelift-helper/` only validates the protocol marker and exits 2; `build --backend cranelift` throws KRY9001. The sandbox has no Rust toolchain and crates.io is unreachable, so no Cranelift code generation is claimed. |

## LLVM backend specifics

- Requires LLVM with opaque pointers (LLVM 15+; the project baseline
  is Clang 17).
- Strings are `%kr_string = type { ptr, i64 }` (pointer + byte
  length; v0.5.1). Printing uses `fwrite` with the explicit length —
  never as a format string, never NUL-truncated; equality is
  length-compare plus `memcmp`; concatenation/indexing/slicing use
  emitted `@kr_str_*` helpers with native abort on out-of-range
  code-point indices. Booleans print as `true`/`false`;
  short-circuit operators use phi nodes.
- Structs are named LLVM struct types; field places and borrows are
  addressed with `getelementptr`, so `&x`, `*r`, `p.x` and `&mut`
  write-through lower to real pointer arithmetic. Enums are `i64`
  variant tags.
- Arrays `[T; N]` are LLVM `[N x T]` types (nested arrays nest);
  literals alloca-and-store, indexing is a bounds-checked GEP
  (`icmp` against `0` and `N`, branching to `call void @abort()`
  plus `unreachable` when out of range), and `len` folds to the
  constant `N`. Arrays pass and return by value like structs.
- **Concurrency is not supported**: `spawn`, `chan<T>()`, `send`,
  `recv`, `join`, and `dup` fail emission with **KRY3102** (use
  `--backend c`). This is a deliberate, loud rejection rather than
  silently wrong IR.
- Methods need no backend support: the checker desugars every
  method call (`recv.name(args)`, including array/string methods
  and `impl` methods) to a plain call of `Type__name` /
  `__arr_<name>_<elem>_<n>` functions before KIR lowering, so C and
  LLVM generate ordinary calls (Stage 6b).
- Optimisation flags: `--opt debug` → unoptimised KIR + `-O0`; `--opt release` → optimised KIR (constant folding/CSE/DCE, re-verified) + `-O2` (Stage 6a).
  No debug-info emission yet (planned).

## C backend specifics

- Generated C declares the runtime helpers and the user functions as
  `kr_fn_<name>` prototypes before definitions (so forward calls
  work), mangles every variable to a unique `kr_v_<name>_<n>` C
  identifier (so shadowing/user names cannot collide with C keywords
  or libc), and escapes string literals as fixed-width octal bytes.
- Signed overflow is defined by compiling with `-fwrapv` where the
  compiler accepts it, matching LLVM two's-complement wrap.
- The generated `.c` file is written next to the output
  (`<output>.c`) so it can be inspected or compiled manually.
- Structs become C structs (`kr_struct_<Name>`), enums C enums
  (tag = variant index), and references C pointers (shared
  references point at `const` pointees); places are C lvalues.
- Arrays `[T; N]` become a generated wrapper struct
  `typedef struct { T v[N]; } kr_arr_<elem>_<N>;` (one per distinct
  array type, emitted in dependency order), so arrays pass/return
  by value like structs instead of decaying to pointers. Indexing
  goes through `kr_bounds_idx(idx, N)`, which prints an error to
  stderr and calls `abort()` when out of range; literals are
  compound literals `(kr_arr_...){ .v = { ... } }`.
- **Concurrency**: `spawn` compiles to `pthread_create` via a
  per-site trampoline (arguments packed by value into a heap
  struct); channels are mutex/condition-variable queues generated
  per element type actually used; `join` is `pthread_join`. The
  CLI always links `-pthread` for C builds. Channels and spawn
  argument packs are never freed (leaked); string allocations are
  freed deterministically (Stage 3, `owned` flag + `kr_drop_string`).
  Conditionally consumed values are destroyed exactly once on every
  path via per-slot runtime drop flags (Stage 6a).
  `dup` is therefore a plain pointer copy.
- **Minimal profile**: generated C declares no `kr_sha256_hex` and
  the CLI does not link `runtime/krypton_runtime.c`; `min`/`max`/
  `abs` are emitted as `static inline` helpers in every profile.
  A minimal build thus needs no runtime objects (test-verified).

## Semantic agreement policy

Both backends implement the same checked AST. Where the platform
C/LLVM semantics can still diverge from the interpreter, this is
documented rather than hidden: variable division by zero (undefined
natively, KRY5001 in the interpreter) and the `INT64_MIN / -1` edge
(wraps in the interpreter, traps natively), float-printing precision (`%g`
vs JS shortest form), task scheduling (native builds use real
OS threads and process exit does not wait for detached tasks; the
interpreter schedules cooperatively, runs spawned tasks to
completion, and reports deadlocks as KRY5005 instead of blocking),
and array bounds failures (KRY5006 with a location in the
interpreter; an abort — stderr message in C, bare `abort()` in
LLVM — natively, with the same program-visible effect of immediate
termination). Stage 4 refined integers follow the same policy:
KRY5008 in the interpreter, abort natively (C prints the range
diagnostic). KIR canonicalizes `i64[lo,hi]` to `i64` storage but
carries the checks: lowering emits `checkrange` builtins at
conversions into refined types (declarations, assignments, call
arguments, returns, struct fields), and both backends implement
them via `kr_check_i64_range`. Generic templates never reach a
backend: the checker monomorphizes to ordinary declarations and
every backend skips the template declarations.

## Stage 5: code generation from KIR

Both native backends now generate from the verified KIR module
(`src/kirC.ts` for C, `src/kirLLVM.ts` for LLVM) rather than
walking the AST. `emitC`/`emitLLVM` still re-check and run the
KIR verification gate first (KRY0002), then lower and generate
from the module; `emitCFromKir`/`emitLLVMFromKir` are the direct
KIR entry points. The pre-Stage-5 AST-walking generators were
retained dormant during the transition and deleted once CI's
native LLVM runs confirmed the KIR-based emitter (PR #4, green).
LLVM concurrency remains KRY3102. One ABI note: sha256 is called
through the runtime's pointer-form `kr_sha256_hex_p`, because a
by-value 24-byte `kr_string` is MEMORY-class (stack/sret) in the
SysV C ABI but register-passed by a bare LLVM declaration.
The conformance corpus deliberately avoids depending on the
divergent corners; new corpus cases must pass on every available
backend.

## Cranelift: remaining work before it may be called a backend

Done: the JSON protocol is frozen as `krypton-cranelift-plan-v1`
(`krypton emit-cranelift` emits it; the Rust helper validates the
marker). Still required, in an environment with a Rust toolchain
and crates.io access (the v0.3 sandbox has neither):

1. Pin `cranelift-*` versions in `backends/cranelift-helper/Cargo.toml`
   and implement the helper: parse the plan, lower functions with
   cranelift-frontend, emit an object file with cranelift-object.
2. Link with the same runtime; add the shared corpus to its
   conformance run.
3. Only then remove the KRY9001 guard in the TypeScript backend.

## WebAssembly target

Planned, not implemented. Intended uses: portable builds and
eventually deterministic smart-contract execution. It will be a
separate emitter from the checked AST with its own runtime profile;
see SMART-CONTRACTS.md. No WASM claim is made for v0.4.

## Embedded targets (designed, not implemented)

Embedded is a first-class target in the architecture
(MASTER-BLUEPRINT.md §5.1, design in EMBEDDED.md), but no embedded
backend exists yet. Today's relevant facts: LLVM IR carries no
target triple/datalayout and declares libc helpers; C output
includes hosted headers and uses `printf`/`malloc`/pthreads on
the paths the minimal profile permits. The verified blocker
inventory and the staged plan (freestanding C emission first,
then LLVM `--target` cross-compilation) live in EMBEDDED.md §8–§9.
