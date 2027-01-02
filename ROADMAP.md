# Roadmap

Milestones are ordered by dependency, not by visibility. A milestone
is "done" only when its feature works through check → run/compile →
native execution with tests, per IMPLEMENTATION-STATUS.md. For the
vision, ecosystem products, and version themes behind this list,
see [MASTER-BLUEPRINT.md](MASTER-BLUEPRINT.md); for the embedded
target design (profiles, architectures, staged milestones), see
[EMBEDDED.md](EMBEDDED.md).

1. **Foundation** — ✅ v0.2: source extracted from the v0.1 zip,
   rename to Krypton with compatibility, CI-friendly build/test.
2. **Front end** — ✅ v0.2 core (functions, control flow, locations,
   depth guards). Remaining: structured error recovery (multiple
   diagnostics per run), unicode identifiers.
3. **Types/modules/generics** — 🔶 v0.3: structs/enums/`match`,
   references, `chan<T>`/`task` types, and file modules (`import`).
   v0.4: fixed-size arrays `[T; N]` (literals, checked indexing,
   bounds checks in all engines). Stage 4: generics over
   functions/types by checker monomorphization, built-in
   `Option<T>`/`Result<T, E>`, refinement-lite `i64[lo,hi]`, and
   `needs { ... }` capability declarations (transitively enforced,
   `--capabilities` grant profile). Stage 6b: methods — `impl`
   blocks for structs/enums (value/`&self`/`&mut self` receivers,
   associated functions, generic impls) desugaring to plain calls,
   plus built-in array methods (`sort`, `rotate`, `join`, …) and
   string `len`/`is_empty`. Next: closures, traits (interfaces),
   dynamic collections.
4. **Ownership/borrowing** — 🔶 v0.3: full move checking plus
   `&`/`&mut` borrowing with non-lexical regions and KRY4xxx
   rejections; spawn transfer rules (no cross-thread references).
   Stage 3: deterministic destruction of owned string/struct/array
   values (`drop(x)`, KRY4015; `owned` strings in both native
   backends; KIR exactly-once drops). Stage 6a: runtime drop
   flags — conditionally consumed values are destroyed exactly
   once on every path. Remaining: channel/spawn-pack freeing,
   reference struct fields, closures over borrows.
5. **Typed IR + optimisation** — ✅ Stage 2: KIR (`src/kir.ts`) with
   verifier, release optimiser (constant folding/CSE/DCE), text
   dump (`emit-kir`), and the KRY0002 gate on `emitC`/`emitLLVM`.
   Stage 5: both native backends generate *from* KIR
   (`src/kirC.ts`, `src/kirLLVM.ts`); KIR carries refinement
   checks (`checkrange`). Legacy AST generators deleted after CI
   native LLVM confirmed the KIR emitter. Stage 6a: `--opt
   release` now runs the KIR optimiser (fold/CSE/DCE,
   re-verified) before native code generation, and the legacy
   generators were deleted. Next: liveness-based passes (e.g.
   mem2reg-style slot promotion).
6. **LLVM backend** — 🔶 v0.2 emitter natively verified in GitHub
   Actions (run 53008822582, Ubuntu + Clang); v0.3 struct/enum/
   reference lowering awaits CI re-verification. Remaining:
   concurrency lowering (KRY3102 today), macOS/Windows runners,
   `-O` level verification, debug info, per-target triple/
   datalayout + cross-compilation for embedded architectures
   (EMBEDDED.md stage E2).
7. **Cranelift backend** — 🔶 protocol v1 frozen and emitted by the
   TS side (`emit-cranelift`); Rust helper is still a marker-checking
   scaffold (KRY9001). Blocked on a Rust toolchain environment.
8. **Runtime/standard library** — 🔶 built-ins + SHA-256, real
   minimal/standard profiles, channels, fixed-size arrays (v0.4).
   v0.5.1: length-aware strings in all engines (byte length,
   code-point `chars`/`slice`/`s[i]`, `+`/`+=` concatenation,
   embedded NULs, strict UTF-8 source reading). Next: dynamic
   collections (vectors/maps), byte buffers,
   io/fs/path/process/time modules behind a documented runtime ABI;
   embedded profile (freestanding emission groundwork, EMBEDDED.md
   stages E1–E2, then HAL/RTOS).
9. **Package manager/tooling** — 🔶 v0.3: manifest + lockfile +
   local-path `add`/`remove`/`update`/`audit`. Next: reproducible
   builds; registries/publishing last.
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
13. **Developer experience** — 🔶 `fmt`/`lint`/`test` plus a v0.3 LSP
    server (diagnostics/hover/documentSymbol) over the same checker.
    Next: debugger info in native builds, source-level profiling hooks.
14. **Quality/performance** — 🔶 fuzz smoke tests + cross-language
    benchmark harness (C row run; Rust/Go/LLVM rows pending
    toolchains). Next: CI matrix (Clang, macOS, Windows), larger fuzz
    corpora in CI, comparative C/Rust/Go benchmarks on equipped
    machines — no performance claims until then.
15. **Production readiness** — stable spec, 1.0 compatibility policy,
    reproducible release builds, security audit of compiler/runtime,
    real-world example applications.
