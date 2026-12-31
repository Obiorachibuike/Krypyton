# CLI reference (v0.3)

Binary name: `krypton` (also runnable as `node dist/cli.js`).
Source files may end in `.kr`, `.krypt`, or legacy `.cbs`.
Exit codes: `0` success, `1` compile/runtime/tool failure (message
printed without a stack trace), `2` usage error.
Diagnostics carry stable codes — see ERROR-CODES.md.

| Command | Behaviour |
|---|---|
| `krypton check <file> [--runtime minimal\|standard]` | Lex, parse (following `import`s), type-check, ownership/borrow-check. Prints warnings (e.g. unused variables) to stderr and `Krypton: no errors found` on success. |
| `krypton run <file> [--runtime minimal\|standard]` | Run with the development interpreter (tasks from `spawn` are scheduled cooperatively; deadlocks are KRY5005). Stdout of the program is printed as-is. |
| `krypton build <file> [-o out] [--backend llvm\|c\|cranelift] [--opt debug\|release] [--runtime minimal\|standard]` | Build a native executable (default output `a.out`, default backend `llvm` via Clang, default opt `debug`, default profile `standard`). `--backend cranelift` exits 1 with KRY9001. Concurrency programs fail on the LLVM backend with KRY3102 (use `--backend c`). Missing `clang`/`cc` is KRY9002 with guidance. The standard profile links `runtime/krypton_runtime.c`; the minimal profile links no runtime objects. Generated IR/C is written next to the output (`<out>.ll`/`<out>.c`). |
| `krypton emit-llvm <file> [-o out.ll] [--runtime ...]` | Write LLVM IR (default `<file>.ll`). KRY3102 for concurrency programs. |
| `krypton emit-c <file> [-o out.c] [--runtime ...]` | Write generated C11 (default `<file>.c`). |
| `krypton emit-cranelift <file>` | Write the `krypton-cranelift-plan-v1` JSON plan for the future Rust helper (default `<file>.cranelift-plan.json`). This emits a *plan*, not machine code; see BACKENDS.md. |
| `krypton test <file>` | Run every zero-parameter `test_*` function in the file through the interpreter; prints `ok`/`FAIL` lines and a summary; exit 1 if any test fails; KRY2004 if none are found. |
| `krypton fmt <file> [-o out]` | Format in place (or to `-o`). AST-based and idempotent; comments are dropped because the lexer does not retain them. |
| `krypton lint <file>` | `check` plus warning report; exits 0 with warnings listed, 1 on errors. Currently the only lint rule is unused variables/parameters (KRYW001, `_`-prefixed names exempt). |
| `krypton new <dir>` / `krypton init [dir]` | Scaffold `main.kr` and `krypton.toml`; refuses to overwrite an existing `main.kr` (KRY2003). |
| `krypton add <path>` | Add a local path dependency: records it in `krypton.toml` `[dependencies]` (name/version read from the target's own `krypton.toml`) and regenerates `krypton.lock`. Local paths only in v0.3 (no registry). Errors are KRY2006. |
| `krypton remove <name>` | Remove a dependency by name from `krypton.toml` and `krypton.lock`. |
| `krypton update` | Regenerate `krypton.lock` from `krypton.toml` (re-reading each dependency's version). |
| `krypton audit` | Verify manifest, dependency paths/versions, and lockfile agree; prints problems as `audit: KRY2006: ...` and exits 1, or `Krypton audit: ok (N dependencies)`. |
| `krypton lsp` | Run the language server on stdio (initialise/shutdown handshake, `textDocument/didOpen|didChange|didClose` full-sync diagnostics with KRY codes, `textDocument/hover`, `textDocument/documentSymbol`). Point your editor at it; see README. |
| `krypton version` | Print the version. |
| `krypton help` | Print usage. |

`--runtime` accepts `minimal` or `standard` (`--profile` is an
alias; both `--runtime X` and `--runtime=X` forms work). Unknown
profile values are KRY2001.

## Not implemented (planned; invoking them is a usage error)

`publish`, `doc`, dependency registries/publishing, workspaces,
build scripts, debugger, profiler. The v0.3 package manager handles
**local path dependencies only** (manifest + lockfile + audit); there
is no registry, version solving, or publishing yet. See ROADMAP.md.
