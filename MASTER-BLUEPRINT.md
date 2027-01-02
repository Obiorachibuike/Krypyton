# Krypton Master Blueprint

> **Status:** living document, v0.4.0 era (2026-12-31). This is the
> single source of truth for Krypton's vision, architecture, and
> ecosystem direction. It does **not** replace the normative docs:
> grammar/semantics live in [LANGUAGE-SPEC.md](LANGUAGE-SPEC.md),
> type rules in [TYPE-SYSTEM.md](TYPE-SYSTEM.md), ownership rules
> in [OWNERSHIP-AND-BORROWING.md](OWNERSHIP-AND-BORROWING.md), and
> the *verified* state of every component in
> [IMPLEMENTATION-STATUS.md](IMPLEMENTATION-STATUS.md). Where this
> blueprint and those documents disagree, the specific document
> wins for its domain — fix the blueprint.
>
> **Honesty rule (applies to the whole project):** shipped,
> in-progress, and planned capabilities are always labelled as such.
> Nothing in this blueprint is a claim that a planned item exists.

## 1. Vision

Krypton is more than a programming language: it is a complete
programming ecosystem — compiler, build system, package
infrastructure, documentation platform, security tooling, IDE, and
(ultimately) community hub — built around one language with one
checker as the single source of truth.

The ecosystem exists to make Krypton the productive, safe choice
for systems programming, backend services, blockchain engineering,
and defensive security tooling — and, over time, for web, mobile,
desktop, AI-adjacent automation, games, and embedded/IoT domains.
Those are ambitions, not current capabilities (§13).

> **One language. Every computing environment.** From embedded
> devices and operating systems to mobile applications, AI,
> blockchain, cybersecurity, games, web applications, and cloud
> infrastructure — one language under several execution profiles
> (§5), never separate incompatible languages.

## 2. Design philosophy

Sequenced deliberately: **reliability first, power second,
adoption third.**

1. **The checker is the security boundary.** Memory safety,
   bounds safety, and data-race freedom for transferred values are
   proven at compile time where possible (ownership/borrowing,
   NLL regions, definite-return, exhaustiveness) and checked at
   run time where not (array bounds). There is no `unsafe` in safe
   code; `INT64_MIN / -1`-class corners are documented divergences,
   never silent surprises.
2. **Explicitness over magic.** No implicit numeric conversion
   (`f64(x)`/`i64(x)` are explicit), no implicit string
   concatenation, no operator overloading in v0.4. Surprising
   behaviour must be written down in the spec before it is coded.
3. **Defined semantics, even for overflow.** `i64` arithmetic wraps
   modulo 2⁶⁴ in *all* engines by definition (interpreter
   `BigInt.asIntN(64, …)`, C `-fwrapv`, LLVM plain `add`/`sub`/`mul`)
   — portable, test-locked, documented.
4. **Stable diagnostics.** Every rejection carries a stable
   `KRYxxxx` code catalogued in [ERROR-CODES.md](ERROR-CODES.md).
   Codes are forever; tools (LSP, Guard, CI) build on them.
5. **Additive evolution.** Pre-1.0 releases are additive: earlier
   programs keep their meaning (`.cbs` legacy files and the
   `ChibuError`/`compile` API aliases are honoured for this reason).
6. **One front end, many backends.** All engines consume the same
   checked AST, so language rules are implemented exactly once.
   A feature is not "done" until it works through
   check → run/compile → native execution with tests, or is
   *loudly* rejected by a backend with a KRY code (never silently
   miscompiled).
7. **Tools consume, never reimplement.** Studio, Package, Guard,
   Docs tooling, and any future product use the official compiler
   APIs, the LSP protocol, and shared project metadata
   (`krypton.toml` / `krypton.lock`). No parallel parsers, no
   second opinion about what a program means.
8. **Designed freestanding from day one.** Embedded is a
   first-class target, not an afterthought: no hidden hosted
   assumptions (OS threads, stdout, an implicit heap) anywhere in
   the language definition. Today's decisions must keep a
   bare-metal, no-OS profile reachable — see EMBEDDED.md, whose
   blocker inventory (§8) is maintained against the real emitters.

## 3. The language today (v0.4.0)

Shipped and verified (details: LANGUAGE-SPEC.md,
IMPLEMENTATION-STATUS.md):

| Area | Shipped |
|---|---|
| Core | functions, `let`/`const`, control flow, blocks/scopes, `say` |
| Types | `i64`, `f64`, `string`, `bool`, `void`, legacy `number` annotation |
| Records | structs (literals, field places), unit enums, exhaustive `match` |
| Ownership | move checking, Copy rules, `&`/`&mut`/`*` borrowing with non-lexical regions, KRY4xxx rejections |
| Arrays | fixed-size `[T; N]`: literals, checked indexing, element borrows, nesting, struct fields, params/returns |
| Modules | `import "file.kr";` declaration merging, cycle detection (KRY2005) |
| Concurrency | `spawn`, `chan<T>()` (`i64`/`f64`/`bool`), `send`/`recv`/`dup`/`join`; no cross-thread references (KRY4014) |
| Profiles | `--runtime minimal|standard` enforced in the checker (KRY3101) |
| Built-ins | `len`, `sha256` (FIPS 180-4), `abs`, `min`, `max`, `i64`/`f64` casts |

Explicitly **not yet**: length-aware strings and the memory-safety
foundation are the v0.5.1 step (in progress on top of v0.4); after
that, generics → `Result`-style error handling → typed-IR (KIR)
refactor. Also absent: closures, dynamic collections
(vectors/maps), reference struct fields. Deterministic drop/free
for owned string/struct/array values and the KIR foundation have
since landed (Stages 2–3); channels/spawn packs still leak, and
conditionally consumed values need drop flags (see
OWNERSHIP-AND-BORROWING.md).

## 4. Compiler and runtime architecture

```
.kr source ─► lexer ─► parser ─► checker ─► checked AST ─┬─► interpreter (cooperative scheduler)
                                                          ├─► LLVM IR emitter ─► clang ─► native
                                                          ├─► C11 emitter ─► cc ─► native (pthreads)
                                                          └─► Cranelift plan (JSON, frozen v1)
```

- **Front end** (`src/lexer.ts`, `src/parser.ts`,
  `src/semantic.ts`): tokens → AST → scoped type/ownership
  checking. The checker is the only place language rules live.
- **Loader** (`src/loader.ts`): resolves `import`s before checking;
  declarations-only merge, diamond dedupe, cycle rejection.
- **Interpreter** (`src/interpreter.ts`): generator-based
  cooperative scheduler; deadlock is detected (KRY5005) instead of
  hanging. This is the reference semantics for conformance tests.
- **LLVM backend** (`src/llvm.ts`): opaque-pointer IR (LLVM 15+);
  structs are named types, enums are `i64` tags, references are
  pointers into slots, arrays are `[N x T]`. Concurrency is
  rejected loudly (KRY3102) until pthread lowering lands.
- **C backend** (`src/cbackend.ts`): C11 output; structs/enums as C
  types, arrays as generated wrapper structs, channels as
  mutex/condvar queues, `spawn` via per-site `pthread_create`
  trampolines. Always links `-pthread`.
- **Cranelift** (`src/craneliftPlan.ts` +
  `backends/cranelift-helper/`): protocol `krypton-cranelift-plan-v1`
  is frozen and emitted; the Rust helper currently only validates
  the marker (KRY9001). No code generation is claimed.
- **Runtime**: `runtime/krypton_runtime.c` (SHA-256) is linked only
  in the standard profile. The minimal profile proves out the
  no-runtime-objects build shape needed for embedded targets.
- **Compiler API** (`src/index.ts`): `tokenize`, `Parser`,
  `checkProgram`, `interpret`, `emitLLVM`, `emitC`, `formatProgram`,
  `VERSION`, error types — the public surface every ecosystem tool
  must use (§7).

## 5. Targets

| Target | Status | Notes |
|---|---|---|
| Native via LLVM | ✅ shipped, CI-verified (Clang 17+, opaque pointers) | Concurrency pending (KRY3102) |
| Native via C11 | ✅ shipped, GCC-verified | Includes concurrency/pthreads |
| Cranelift | 🔶 protocol frozen, no codegen | Needs a Rust-toolchain environment (§11) |
| WebAssembly | ⬜ planned | Separate emitter from the checked AST; intended for portable builds, Docs playground, and the smart-contract profile (SMART-CONTRACTS.md) |
| Embedded | ⬜ designed, not implemented | First-class target (§5.1, EMBEDDED.md): freestanding profile, tiny-MCU → Cortex-A range (ESP32, STM32, AVR, ARM Cortex-M/A, RISC-V), HAL over C interop. The minimal runtime profile is today's on-ramp; no embedded claim exists until stage E1/E2 lands with measured evidence |

### 5.1 Execution profiles

One language under several profiles — checker gates plus
libraries, never dialects (detail: EMBEDDED.md §2):

| Profile | Scope |
|---|---|
| **Krypton Core** | General-purpose programming (today's standard profile) |
| **Krypton Systems** | Low-level/systems: io/fs/process modules, C interop |
| **Krypton Embedded** | Microcontrollers and bare-metal firmware; no_std-style, freestanding, linker-script aware |
| **Krypton Web** | Web apps and WebAssembly; deterministic subset doubles as the smart-contract profile |
| **Krypton AI** | ML/data libraries for training (Core) and inference (Core/Embedded/Web); libraries, not compiler modes |

## 6. Ecosystem products

One ecosystem, several capabilities. They are separate *products*
in responsibility, not separate applications from day one: each
starts as compiler/CLI/LSP surface and grows a UI only when the
underlying capability is real.

| Product | Responsibility | Today | Next |
|---|---|---|---|
| **Krypton Build** | Build system & compiler orchestration | `krypton check/run/build/test/fmt/lint`, `krypton.toml` manifests | Reproducible + incremental builds; `--opt`/profile matrix verification |
| **Krypton Test** | Unit/integration/property testing | `krypton test` runner; `node --test` corpora incl. cross-engine conformance | Property-based testing; coverage hooks |
| **Krypton Package** | Dependencies & registry | Local-path `add/remove/update/audit`, `krypton.lock`, KRY2006 | Semver constraints + solver; registry protocol (§8) |
| **Krypton Docs** | Learning & reference platform | Markdown docs + spec in-repo; `examples/` | Generated API docs from checker data; WASM playground (needs WASM target) |
| **Krypton Guard** | Security & quality analysis | Checker KRY codes, `krypton audit`, SECURITY-POLICY.md | Lint rule set, dependency vulnerability data, supply-chain checks |
| **Krypton Studio** | Official IDE | LSP server (diagnostics/hover/document symbols) — the foundation | LSP in mainstream editors; then a Studio app (navigation, debugger, terminal, project UI) built on LSP/DAP |
| **Krypton Debug** | Debugging & profiling | Location-rich errors; planned native debug info | DAP server; sampling profiler hooks |
| **Krypton Forge** | Templates & scaffolding | `krypton init/new` basics | Richer project templates (lib, binary, contract, service) |
| **Krypton Learn** | Interactive education | Examples + docs tutorials | Interactive, checker-driven exercises (needs Docs/WASM) |
| **Krypton Hub** | Community & discovery | GitHub repository | Package/project discovery over the registry |
| **Krypton Cloud** | Cloud builds & collaboration | GitHub Actions CI only | Hosted builds once the registry protocol exists |

Per-product notes:

- **Studio** ships *through* the LSP: any LSP-capable editor gets
  Krypton intelligence immediately, and the official Studio is a
  client of the same protocol — never a fork of the language rules.
- **Guard** is compiler-first: its highest-signal checks already
  exist as KRY rejections (use-after-move, dangling references,
  bounds, cross-thread references). Guard-the-product adds
  project-level analysis (dependencies, secrets, supply chain) on
  top, and must report through the same code catalogue.
- **Package/Hub/Cloud are sequenced last on purpose**: a registry
  without a stable language and reproducible builds would freeze
  the wrong things (§14).

## 7. Integration architecture (one rule)

Every ecosystem tool integrates through exactly three surfaces:

1. **Compiler APIs** (`src/index.ts` exports) for parsing,
   checking, interpreting, formatting, and emission.
2. **The language server** (`src/lsp.ts`, stdio LSP) for editor
   intelligence: diagnostics (with KRY codes), hover, symbols.
3. **Shared project metadata**: `krypton.toml` (manifest),
   `krypton.lock` (resolution), detected profiles/backends, and
   the loader's import graph.

Consequences: a new tool that needs a language fact asks the
checker; a new language feature must be visible through these
surfaces (checker → interpreter/backends → LSP data) before UIs
consume it; and no product may ship its own parser or type rules.
This is what keeps Studio, Guard, Docs, and CI from drifting
into four slightly different languages.

## 8. Package registry and developer infrastructure

Today: local-path dependencies only. `krypton add <path>` records
the path in `krypton.toml`, copies name/version from the target's
own manifest, and regenerates `krypton.lock`; `audit` verifies
manifest/lockfile agreement. There is no registry, no version
solving beyond the lockfile, and no publishing.

Design commitments for the registry phase (v0.9, §10) — decisions
still to be taken and recorded here when made:

- A versioned registry protocol (index + artifact metadata),
  consumable by `krypton add/update` without changing user code.
- Semantic versioning with a solver that respects the lockfile;
  lockfile remains the reproducibility anchor.
- Integrity/signing of published artifacts and yank/revoke policy
  before any public registry opens (Guard owns the checks).
- Public and private registries behind the same client.
- Reproducible builds as the acceptance test: same lockfile +
  same source ⇒ same behaviour on every backend, verified in CI.

## 9. Security architecture

- **Compiler-enforced safety** (shipped): ownership/borrowing
  rejections (KRY4xxx), no raw pointers, bounds-checked indexing,
  exhaustive `match`, no cross-thread references, mandatory
  definite-return. Claims are precise and bounded by the known
  limits (no drop/free yet; conservative merging; documented
  numeric divergences) — see OWNERSHIP-AND-BORROWING.md.
- **Crypto**: SHA-256 (FIPS 180-4) in the standard-profile runtime;
  further primitives only via audited implementations
  (CYBERSECURITY.md roadmap). No home-grown cryptography.
- **Supply chain**: lockfile integrity, `krypton audit`, and —
  with the registry — signed artifacts (§8). Secret/credential
  scanning belongs to Guard-the-product and does not exist yet;
  do not claim it.
- **Process**: vulnerability reporting via SECURITY-POLICY.md;
  security fixes land with regression tests and a KRY/CHANGELOG
  entry like any other change.
- **Smart-contract security** (future WASM profile): deterministic,
  metered execution with the static analyses listed in
  SMART-CONTRACTS.md, each with negative tests per vulnerability
  class before claims are made.

## 10. Version roadmap

| Version | Theme | Exit criteria (abbreviated) |
|---|---|---|
| v0.1–v0.2 ✅ | Foundation | Source extracted, rename + compat, CI-friendly build/test, LLVM+C backends |
| v0.3 ✅ | Ownership engine | Structs/enums/`match`, borrowing, modules, profiles, concurrency, package manager (local), LSP |
| v0.4 🔶 | Complete language core | Fixed-size arrays ✅ (PR #2, merged); generics/error handling/typed IR moved to the v0.5 sequence below |
| v0.5 | Language expansion | String runtime & memory-safety foundation (v0.5.1: length-aware UTF-8 strings, concatenation, indexing/slicing, cross-backend consistency), then typed IR + deterministic destruction (Stages 2–3), generics/`Option`/`Result`/refinement-lite/`needs` capabilities (Stage 4) ✅, backends generating from KIR (Stage 5) ✅, dynamic collections, io/fs/path/process/time modules behind a documented runtime ABI; embedded-profile groundwork (freestanding C emission, stage E1 — EMBEDDED.md §9) |
| v0.6 | Backend & networking | LLVM concurrency, Cranelift codegen in a Rust-equipped environment, networking stack |
| v0.7 | Blockchain | Byte/serialization/crypto modules; deterministic WASM profile |
| v0.8 | Cybersecurity | Audited crypto/KDF/CSPRNG modules; defensive tooling examples |
| v0.9 | Ecosystem | Registry protocol + client, reproducible builds, Studio/Docs platforms on LSP |
| v1.0 | Production | Stable spec + compatibility policy, release reproducibility, external security audit, real-world applications |

Detail and ordering rationale: [ROADMAP.md](ROADMAP.md). A version
is "done" only when its features pass the conformance rule (§2, principle 6).

## 11. Repository structure

```
src/            compiler front end, checker, interpreter, emitters, LSP, package manager, CLI
runtime/        krypton_runtime.c (SHA-256; standard profile only)
backends/       cranelift-helper/ (Rust protocol validator; no codegen yet)
tests/          node:test corpora — incl. cross-engine conformance (backends, arrays, concurrency)
examples/       runnable .kr programs (hello, borrowing, concurrency, arrays, modules/, ...)
bench/          cross-language benchmark harness (result-verified; Rust/Go rows need toolchains)
*.md            spec, status, and product docs at the root; docs/LANGUAGE-SPEC-v0.1.md is frozen history
.github/        CI (Node 22 + Clang; npm test)
```

Workflow: one branch per milestone slice → PR → CI green
(including native Clang LLVM) → maintainer merge. Error codes,
changelog, spec, and status docs are updated in the same change
as the code — a feature without its docs and tests is not merged.

## 12. Testing, quality, and release standards

- **Conformance rule:** every language feature is tested on the
  interpreter and on each native backend that claims it, with
  identical expected output; backend gaps are loud KRY rejections
  with tests (KRY3102, KRY9001 pattern).
- **Negative tests:** every KRY code has at least one rejection
  test; every documented divergence (BACKENDS.md) is deliberate
  and listed, never discovered by users.
- **Fuzz smoke tests** run in the suite; larger fuzzing in CI is
  roadmap work, not a current claim.
- **No performance claims** until benchmarks run on machines with
  the comparison toolchains (Rust/Go rows are currently skipped
  in the sandbox; CI covers LLVM).
- **Releases:** semver-style bumps in `package.json` +
  `src/index.ts` `VERSION`; CHANGELOG entry per release;
  additive-only within a pre-1.0 minor.

## 13. Long-term ambitions (goals, not capabilities)

| Existing ecosystem | Krypton's ambition |
|---|---|
| C / C++ | Native and embedded systems |
| Rust | Safe, high-performance programming |
| Go | Backend, networking and concurrency |
| Solidity | Blockchain and smart contracts |
| Python | AI, automation, data and cybersecurity |
| Java / Kotlin | Enterprise and application development |
| Swift | Native application development |

Each row is gated by the roadmap (§10): e.g. embedded waits for a
bare-metal profile, smart contracts wait for the deterministic
WASM profile, and "Rust-class safety" waits for drop/free.

## 14. Development order

1. **Krypton Compiler** — reliable language and runtime. ← *here* (v0.5.1: string runtime & memory-safety foundation)
2. **Krypton Build** — consistent project/build workflow (mostly shipped; reproducibility next)
3. **Krypton Package** — reusable, distributable libraries (local today; registry in v0.9)
4. **Krypton Docs** — document every implemented feature, continuously
5. **Krypton Guard** — security and code-quality standards on the checker
6. **Krypton Studio** — official IDE around the compiler/LSP tooling
7. **Krypton Hub / Cloud** — collaborative ecosystem last, on top of 1–6

## 15. How to use this document

- Contributors/agents: read this first, then the domain doc for
  your change (spec, type system, ownership, backends, status).
- Feature proposals: state which product(s) they serve, which
  integration surface (§7) they go through, and what the
  conformance tests will be.
- When reality changes, update this blueprint and the domain doc
  in the same PR. Stale blueprints are worse than none.
