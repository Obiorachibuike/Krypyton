# CLI reference (v0.2)

Binary name: `krypton` (also runnable as `node dist/cli.js`).
Source files may end in `.kr`, `.krypt`, or legacy `.cbs`.
Exit codes: `0` success, `1` compile/runtime/tool failure (message
printed without a stack trace), `2` usage error.
Diagnostics carry stable codes — see ERROR-CODES.md.

| Command | Behaviour |
|---|---|
| `krypton check <file>` | Lex, parse, type-check, ownership-check. Prints warnings (e.g. unused variables) to stderr and `Krypton: no errors found` on success. (The v0.1 `check` skipped semantic analysis; v0.2 does not.) |
| `krypton run <file>` | Run with the development interpreter. Stdout of the program is printed as-is. |
| `krypton build <file> [-o out] [--backend llvm\|c\|cranelift] [--opt debug\|release]` | Build a native executable (default output `a.out`, default backend `llvm` via Clang, default opt `debug`). `--backend cranelift` exits 1 with KRY9001. Missing `clang`/`cc` is KRY9002 with guidance. Generated IR/C is written next to the output (`<out>.ll`/`<out>.c`). |
| `krypton emit-llvm <file> [-o out.ll]` | Write LLVM IR (default `<file>.ll`). |
| `krypton emit-c <file> [-o out.c]` | Write generated C11 (default `<file>.c`). |
| `krypton test <file>` | Run every zero-parameter `test_*` function in the file through the interpreter; prints `ok`/`FAIL` lines and a summary; exit 1 if any test fails; KRY2004 if none are found. |
| `krypton fmt <file> [-o out]` | Format in place (or to `-o`). AST-based and idempotent; comments are dropped because the lexer does not retain them. |
| `krypton lint <file>` | `check` plus warning report; exits 0 with warnings listed, 1 on errors. Currently the only lint rule is unused variables/parameters (KRYW001, `_`-prefixed names exempt). |
| `krypton new <dir>` / `krypton init [dir]` | Scaffold `main.kr` and `krypton.toml`; refuses to overwrite an existing `main.kr` (KRY2003). |
| `krypton version` | Print the version. |
| `krypton help` | Print usage. |

## Not implemented (planned; invoking them is a usage error)

`add`, `remove`, `update`, `audit`, `publish`, `doc`, dependency
management, workspaces, registries, lockfiles, build scripts, LSP,
debugger, profiler. Project scaffolding (`new`/`init`) exists; the
package manager does not. See ROADMAP.md for the intended order.
