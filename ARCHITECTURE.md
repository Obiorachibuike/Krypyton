# Architecture

## Pipeline

```
source (.kr/.krypt/.cbs)
  -> lexer        src/lexer.ts      tokens with locations (KRY100x)
  -> parser       src/parser.ts     AST (src/ast.ts), depth-guarded
  -> checker      src/semantic.ts   scopes, types, returns, ownership/warnings
  -> one of:
       interpreter src/interpreter.ts   typed tree-walking evaluator (dev tool)
       LLVM emitter  src/llvm.ts        textual LLVM IR -> clang -> native exe
       C emitter     src/cbackend.ts    C11 source -> cc -> native exe
       formatter     src/formatter.ts   AST -> canonical source (krypton fmt)
runtime           runtime/krypton_runtime.c   SHA-256 + numeric helpers,
                                              linked into native C/LLVM builds
cli               src/cli.ts        commands, tool discovery, diagnostics
```

## Design decisions

- **One checker, many engines.** Type/ownership checking lives in
  `src/semantic.ts` and runs before interpretation, formatting
  (formatting is syntax-only), and both code emitters. The test suite
  enforces that engines agree on a shared conformance corpus, so
  semantic drift between backends is a test failure, not a surprise.
- **TypeScript front end, native artifacts.** `dist/cli.js` is only
  the compiler; built executables are standalone machine code linked
  against libc (printf/strlen/strcmp/fabs) plus the Krypton runtime.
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

- Borrowing analysis extends `semantic.ts` (state per variable gains
  borrow sets and regions); the AST gains reference expressions
  before any backend work, and all backends must be updated together
  or the feature stays unshipped.
- Modules will be a lexer/parser/checker concern (one module per
  file, explicit imports) before becoming a packaging concern.
- A Rust Cranelift helper will consume a versioned JSON encoding of
  the typed AST from the TypeScript checker; it must not reimplement
  semantic rules in Rust.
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
| `tests/` | node:test suites (language, backends, CLI, fuzz seeds) |
| `bench/` | reproducible micro-benchmark script |
| `backends/cranelift-helper/` | Rust scaffold (not yet functional) |
| `docs/LANGUAGE-SPEC-v0.1.md` | frozen historical v0.1 specification |
| `ChibuScript-v0.1.zip` | untouched original snapshot for reference |
