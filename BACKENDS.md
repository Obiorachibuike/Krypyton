# Backends

Krypton v0.2 has two native backends behind one front end, plus an
explicitly unavailable third. All are exercised by the shared
conformance corpus in `tests/backends.test.cjs`:

| Backend | How | Toolchain needed | Verified natively? |
|---|---|---|---|
| LLVM (`--backend llvm`, default) | TypeScript emits textual LLVM IR (opaque pointers); CLI invokes `clang` to build the executable, linking `runtime/krypton_runtime.c` | Clang 17+ | **Yes, in CI**: the v0.2 sandbox has no Clang (the test is reported *skipped* there, not passed), but GitHub Actions run [53008822582](https://github.com/Obiorachibuike/Krypyton/actions/runs/53008822582) installed Clang and concluded `success` at commit `d787eb0`, which includes building and running the LLVM conformance corpus. macOS/Windows runners are not yet in the matrix. |
| C (`--backend c`) | TypeScript emits C11; CLI invokes `cc` (`$CC` respected) with `-fwrapv`, linking the runtime | any C11 compiler | **Yes**: GCC 12.2 in the sandbox built and ran the full conformance corpus with output identical to the interpreter, including SHA-256 vectors. |
| Cranelift (`--backend cranelift`) | planned Rust helper | Rust + Cranelift crates | **No**: the TS adapter throws KRY9001 and the Rust helper under `backends/cranelift-helper/` is a scaffold that exits. Its crate versions are unverified (no Rust toolchain was available). |

## LLVM backend specifics

- Requires LLVM with opaque pointers (LLVM 15+; the project baseline
  is Clang 17).
- Strings print via a `"%s\n"` format constant, never as the format;
  string equality uses `strcmp`; booleans print as `true`/`false`;
  short-circuit operators use phi nodes.
- Optimisation flags: `--opt debug` → `-O0`, `--opt release` → `-O2`.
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

## Semantic agreement policy

Both backends implement the same checked AST. Where the platform
C/LLVM semantics can still diverge from the interpreter, this is
documented rather than hidden: variable division by zero (undefined
natively, KRY5001 in the interpreter), i64 overflow (wraps natively,
bigint in the interpreter), and float-printing precision (`%g`
vs JS shortest form). The conformance corpus deliberately avoids
depending on the divergent corners; new corpus cases must pass on
every available backend.

## Cranelift: remaining work before it may be called a backend

1. Freeze and version the JSON protocol (typed AST → helper).
2. Implement the helper against pinned Cranelift crates in an
   environment with a Rust toolchain; vendor/lock versions.
3. Emit object files via cranelift-object and link with the same
   runtime; add the shared corpus to its conformance run.
4. Only then remove the KRY9001 guard.

## WebAssembly target

Planned, not implemented. Intended uses: portable builds and
eventually deterministic smart-contract execution. It will be a
separate emitter from the checked AST with its own runtime profile;
see SMART-CONTRACTS.md. No WASM claim is made for v0.2.
