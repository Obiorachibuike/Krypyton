# ChibuScript

A TypeScript-based compiler front end for an experimental general-purpose language targeting native executables.

## Repository snapshot

`ChibuScript-v0.1.zip` is the original project upload. The latest ownership-checker update has been validated locally, but its updated source bundle has not yet been added to this repository.

## Latest local verification (2026-12-31)

- `npm test`: 14 tests passed.
- Native Hello World build with Clang succeeded and ran without Node.js.
- The ownership checker is an initial conservative implementation, not a complete Rust-equivalent borrow checker.

## Build and test

Requires Node.js 20+, TypeScript 5.8+, and Clang 17+ for native builds.

```bash
npm test
node dist/cli.js check examples/hello.cbs
node dist/cli.js build examples/hello.cbs -o hello
./hello
```

## Safety and roadmap

Still outstanding: non-lexical lifetimes, reborrowing, assignment/mutation analysis, deterministic drop semantics, thread-safety analysis, minimal and standard runtime profiles, native concurrency, package management, LSP/editor tooling, and reproducible Rust/C/Go benchmarks.

Do not claim Rust-level memory safety or performance until these guarantees and benchmarks are complete.
