# Roadmap

Milestones are ordered by dependency, not by visibility. A milestone
is "done" only when its feature works through check → run/compile →
native execution with tests, per IMPLEMENTATION-STATUS.md.

1. **Foundation** — ✅ v0.2: source extracted from the v0.1 zip,
   rename to Krypton with compatibility, CI-friendly build/test.
2. **Front end** — ✅ v0.2 core (functions, control flow, locations,
   depth guards). Remaining: structured error recovery (multiple
   diagnostics per run), unicode identifiers.
3. **Types/modules/generics** — 🔶 v0.2 types only. Next: modules and
   imports (one module per file), then generics over functions.
4. **Ownership/borrowing** — 🔶 v0.2 moves for strings, const
   enforcement, conservative branch/loop merging. Next: `&`/`&mut`
   borrowing with conflict rules, lifetimes, deterministic drop/free
   of owned allocations, thread-safety analysis when concurrency
   arrives.
5. **Typed IR + optimisation** — 🔶 v0.2 has a checked AST feeding
   emitters directly. Next: a typed IR/CFG shared by backends,
   constant folding (with the division-by-zero cases decided),
   dead-code elimination in native output.
6. **LLVM backend** — 🔶 v0.2 emitter complete for the language
   subset; native execution verified in GitHub Actions (run
   53008822582, Ubuntu + Clang). Remaining: macOS/Windows runners,
   `-O` level verification, debug info.
7. **Cranelift backend** — ⬜ scaffold only (KRY9001). Blocked on a
   Rust toolchain environment; protocol frozen before code.
8. **Runtime/standard library** — 🔶 v0.2 built-ins + SHA-256 C
   runtime. Next: byte buffers, collections, io/fs/path/process/time
   modules behind a documented runtime ABI; real minimal profile.
9. **Package manager/tooling** — 🔶 `new`/`init` scaffolding only.
   Next: manifest semantics, lockfile, local-path dependencies,
   reproducible builds; registries/publishing last.
10. **Blockchain infrastructure + WASM** — ⬜ design documented
    (BLOCKCHAIN-DEVELOPMENT.md); byte/serialization/crypto modules
    are the entry points.
11. **Smart contracts** — ⬜ design documented (SMART-CONTRACTS.md);
    deterministic metered WASM profile, checked arithmetic, ABI and
    the listed static analyses are prerequisites, with negative
    tests per vulnerability class.
12. **Cybersecurity libraries** — 🔶 compiler hardening + SHA-256 in
    v0.2 (CYBERSECURITY.md). Planned: secure compare/KDF/signing via
    audited implementations, CSPRNG, path/permission helpers, TLS,
    and defensive example tools.
13. **Developer experience** — 🔶 `fmt`/`lint`/`test` in v0.2. Next:
    LSP server over the same checker, debugger info in native
    builds, source-level profiling hooks.
14. **Quality/performance** — 🔶 fuzz smoke tests + one micro-
    benchmark. Next: CI matrix (Clang, macOS, Windows), larger fuzz
    corpora in CI, comparative C/Rust/Go benchmarks with a fixed
    harness — no performance claims until then.
15. **Production readiness** — stable spec, 1.0 compatibility policy,
    reproducible release builds, security audit of compiler/runtime,
    real-world example applications.
