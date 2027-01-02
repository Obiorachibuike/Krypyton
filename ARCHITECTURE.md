# Architecture

## Pipeline

```
source (.kr/.krypt/.cbs)
  -> loader       src/loader.ts     follows `import "..."`, merges declarations
  -> lexer        src/lexer.ts      tokens with locations (KRY100x)
  -> parser       src/parser.ts     AST (src/ast.ts), depth-guarded
  -> checker      src/semantic.ts   scopes, types, borrowing (NLL), returns,
                                    warnings, runtime-profile gating
  -> one of:
       interpreter src/interpreter.ts   typed tree-walking evaluator (dev tool);
                                        generator-based cooperative scheduler
                                        for spawn/channel tasks
       LLVM emitter  src/llvm.ts        textual LLVM IR -> clang -> native exe
                                        (concurrency: KRY3102)
       C emitter     src/cbackend.ts    C11 source -> cc -> native exe
                                        (concurrency: pthreads)
       formatter     src/formatter.ts   AST -> canonical source (krypton fmt)
       Cranelift plan src/craneliftPlan.ts  JSON protocol v1 for the Rust helper
       LSP server    src/lsp.ts         stdio diagnostics/hover/documentSymbol
runtime           runtime/krypton_runtime.c   SHA-256 (standard profile)
package manager   src/package.ts    krypton.toml/krypton.lock, add/remove/
                                    update/audit (local paths only)
cli               src/cli.ts        commands, tool discovery, diagnostics
```

## Design decisions

- **One checker, many engines.** Type/ownership/borrow checking
  lives in `src/semantic.ts` and runs before interpretation, both
  code emitters, and the Cranelift plan emitter (formatting is
  syntax-only). The test suite enforces that engines agree on shared
  conformance corpora, so semantic drift between backends is a test
  failure, not a surprise. Runtime profiles (`minimal`/`standard`)
  are enforced in the checker (KRY3101), so every engine sees the
  same feature set for a given profile.
- **Concurrency without shared mutable syntax.** `spawn` transfers
  arguments by value (references are rejected, KRY4014), channels
  are the only shared objects, and `join` consumes the task handle.
  The interpreter implements this with a cooperative generator
  scheduler (one `Interpreter` instance per task, shared channel
  queues and output); the C backend uses real pthreads. The LLVM
  backend rejects concurrency loudly (KRY3102) instead of emitting
  plausible-but-wrong IR.
- **TypeScript front end, native artifacts.** `dist/cli.js` is only
  the compiler; built executables are standalone machine code linked
  against libc (printf/fwrite/memcmp/fabs, malloc/memcpy for
  string concatenation) plus the Krypton runtime.
- **Two native backends behind one interface** (`src/backend.ts`):
  LLVM (default; requires Clang 17+ for opaque-pointer IR) and C
  (requires any C11 compiler). The C backend exists because it makes
  native verification possible with ubiquitous toolchains and gives
  users a fallback; generated C is a legitimate compilation strategy
  used by several real toolchains. Cranelift is reserved behind the
  same interface but currently throws KRY9001 — see BACKENDS.md.
- **No shell in the build path.** The CLI spawns `clang`/`cc` with
  argument arrays, so file names cannot inject shell commands.
- **Diagnostics are data.** `KryptonError` carries code/line/column;
  the CLI prints the message only. Internal failures are reported as
  KRY0001 without stack traces (details in ERROR-CODES.md).
- **Legacy compatibility.** `.cbs` inputs, the v0.1 exported API, and
  `ChibuError` (an alias of `KryptonError`) are retained. The old
  `number` type is a deprecated flexible annotation on `let` only.

## Where things will grow

- Borrowing landed in v0.3 as borrow records with non-lexical
  regions in `semantic.ts`; reference struct fields, closures, and
  drop semantics are the remaining ownership work.
- Modules landed in v0.3 as file imports merged before checking
  (`src/loader.ts`); the package manager (`src/package.ts`) handles
  local path dependencies with a manifest and lockfile. A registry
  is future work.
- The Cranelift JSON protocol is frozen (`krypton-cranelift-plan-v1`);
  the Rust helper still needs implementing in a Rust-equipped
  environment and must not reimplement semantic rules in Rust.
- WebAssembly/smart-contract targets are new emitters from the same
  checked AST plus a deterministic runtime profile; they are not
  forks of the front end. See BLOCKCHAIN-DEVELOPMENT.md and
  SMART-CONTRACTS.md.

## Repository layout

| Path | Contents |
|---|---|
| `src/` | compiler front end, checker, interpreter, emitters, formatter, CLI |
| `runtime/` | native runtime helpers linked into built programs |
| `examples/` | runnable programs (`.kr`, plus legacy `.cbs`) |
| `tests/` | node:test suites (language, borrowing, modules, backends, concurrency, profiles, LSP, package manager, CLI, fuzz seeds) |
| `bench/` | reproducible micro-benchmark script |
| `backends/cranelift-helper/` | Rust scaffold (not yet functional) |
| `docs/LANGUAGE-SPEC-v0.1.md` | frozen historical v0.1 specification |
