# Compiler research: Blood's architecture vs. Krypton's

Status: research document (2026-12-31). Written from **direct inspection**
of `anomalyco/blood` (branch `dev`, shallow clone) and of this
repository at v0.5.1. Nothing here is copied code; principles are
extracted and re-implemented originally for Krypton. Blood is
self-hosting (its compiler is written in Blood, ~2,568 `.blood` files
under `compiler/`, ~1,372 test files); Krypton is a ~5,800-line
TypeScript frontend + backends with 198 tests. The scale difference
is the context for every comparison below.

## 1. Blood's major architectural decisions (verified in source)

### 1.1 Pipeline shape

`compiler/README.md` maps the pipeline explicitly:

| Stage | Blood directories |
|---|---|
| Front end (lex, parse, AST, ingest, resolve) | `syntax/`, `ingest/`, `resolve/`, `rewrite/` |
| Types, derives & compile-time eval | `check/`, `derive/`, `eval/`, `comptime/` |
| Ownership, CFG & BIR verification | `cfg/`, `own/`, `prove/`, `bir/`, `ir/` |
| Code generation, linking & backends | `codegen/`, `emit/`, `llvm/`, `asm/`, `link/`, `dev/`, `dev_arm64/`, `dev_x64/` |
| Store, query engine & serialization | `store_v2/`, `query/`, `codec/` |
| Driver, diagnostics, lint & tooling | `drive/`, `drive_core/`, `diag/`, `print/`, `lint/`, `find/`, `lsp/`, `runner/` |

Three decisions stand out:

1. **One typed middle IR (BIR) is the contract.** `compiler/bir/`
   contains the IR definition (`bir.blood`), generated op tables
   (`bir_ops_gen.blood`), operands (`operands.blood`), layout hashing
   (`layout_hash.blood`), a versioned serialization envelope
   (`WIRE_VERSION`, currently 34, with per-record cost accounting),
   symbol ids, and dedicated verification test files
   (`bir_verify_tests.blood`, `views_verify_tests.blood`). Backends
   (`llvm/`, `asm/`, `dev_x64/`, `dev_arm64/`) consume BIR; language
   rules are not re-implemented per backend.
2. **Ownership is a separate, verified pass over CFG/BIR**, not fused
   into type checking. `compiler/own/` implements origin tracking
   (where each view came from), loan lifetimes ending at last use,
   `linear` types that must be released exactly once, and
   `defer`/`errdefer` LIFO unwinding — with named refusal rules
   (`use_after_move`, `live_view`, `move_from_index`, …) in
   `docs/guide/ownership.md`. There is no lifetime syntax.
3. **Effects are part of signatures.** `fn f(x: T) -> U needs { S }
   fails { E }` (`docs/guide/effects.md`): services (capabilities)
   must be declared and are wired at roots with `provide { L }`;
   unhandled failures are compile errors (`unhandled_failure`,
   `undeclared_failure`). Capability sandboxing is tested
   (`cap_sandbox_tests.blood`).

### 1.2 Other notable decisions

- **Incremental store + query engine** (`store_v2/`, `query/`,
  `codec/`): compilation results are serialized, hashed, and reused;
  BIR layout hashes gate cache validity.
- **Multiple native backends**: LLVM (`llvm/`), handwritten assembly
  generators (`asm/`, `dev_x64/`, `dev_arm64/`), and a C FFI boundary
  (`codegen/c_ffi.blood`) — one IR, many emitters.
- **Performance is a compiler feature, not folklore**
  (`docs/guide/perf.md`): `--self-profile` stage timings, `--prove`
  check counts before LLVM, `@budget(...)` resource budgets that trap
  at the offending allocation, per-function `@overflow(wrap|trap)`,
  `black_box`, PGO/LTO flags, interleaved rival benchmarking
  (`blood profile --against`) with regressions failing the run.
- **Diagnostics are a package** (`diag/`), with hint-carrying
  refusals (`diag_hint_tests.blood`) rather than bare error strings.
- **Testing density is structural**: nearly every module ships
  `*_tests.blood` siblings (1,372 test files). Ownership has fuzz
  coverage (`own_fuzz_tests.blood`).

## 2. How Krypton compares today (v0.5.1, verified in source)

| Area | Blood | Krypton today | Gap |
|---|---|---|---|
| Frontend | lex/parse/ingest/resolve/rewrite stages | `lexer.ts`, `parser.ts`, `ast.ts` directly | Moderate: no separate resolve/ingest; acceptable at current size |
| Type checking | dedicated `check/` (~200 files) | `semantic.ts` (types + ownership + profiles in one checker) | Moderate: fused passes limit independent verification |
| Ownership | origin-based, separate pass, linear types, defer/errdefer | move/borrow checker fused in `semantic.ts`; no destruction | **High**: no drop/free; see Stage 3 |
| Intermediate IR | BIR: typed ops, operands, CFG, verifier, wire format, layout hash | **none** — backends consume the checked AST directly | **Highest (this milestone)** |
| Backends | LLVM + asm x64/arm64 from BIR | LLVM IR text + C11 from AST; Cranelift is a frozen protocol plan (`craneliftPlan.ts`), no codegen | High: rules duplicated per backend |
| Effects/capabilities | `needs`/`fails` in every signature, `provide` wiring | runtime profiles (`--runtime minimal/standard`) gate builtins only | High: planned Stage 4/5 |
| Incremental | query store + serialized BIR + hashes | none; full recompile per invocation | Moderate (matters when packages grow) |
| Diagnostics | `diag/` package, hints | `KryptonError` with stable `KRYxxxx` codes + locations; LSP surfaces them | Moderate: codes exist; "help/why" text and multi-diagnostics are future work |
| Testing | 1,372 test files, fuzz, e2e, conformance | 198 tests across 15 files; differential interpreter/C/LLVM parity; ASan run | Moderate: strong parity culture, thin unit/fuzz coverage per subsystem |
| Perf tooling | self-profile, budgets, prove counts, rival bench | benchmark harness script; manual `time`/medians recorded in docs | Moderate |

Krypton's genuine strengths to preserve: a single checker that
rejects ill-typed/ill-owned programs before any backend runs;
byte-exact differential testing (interpreter = C = LLVM) which
already caught real divergences; honest capability labelling
(KRY3102/KRY9001 instead of silent wrong code); and a small,
readable codebase (~5,800 lines) where a new IR layer is affordable.

## 3. Features worth adopting (in priority order)

1. **A typed, verified middle IR (KIR) as the backend contract** —
   Blood's central lesson. Krypton gets: basic blocks + explicit CFG,
   typed SSA-temporary instructions, explicit slots/memory ops,
   ownership annotations (`move`/`borrow`/`drop` as data), source
   locations on every instruction, and an **independent verifier**
   that runs between lowering and codegen. Invalid IR never reaches
   a backend (diagnostic KRY9003-class internal error becomes
   impossible to emit silently).
2. **Named ownership refusals with origin tracking** — Blood's
   origin sets ("this view came from `a`, `b`") are more precise
   than Krypton's current root-symbol borrows. Adopt incrementally
   in Stage 3 (deterministic destruction): exact-once drop,
   LIFO scope cleanup, early-return/error-path cleanup.
3. **Effect/capability declarations in signatures** (`needs { … }`)
   as the enforcement mechanism for the blockchain/secure profiles —
   adapted to Krypton's profile system, not copied wholesale.
4. **Layout/struct-def hashing and a versioned KIR text format** for
   caching and golden tests — cheap now, expensive later.
5. **Compiler self-profiling counts** (`--prove`-style: how many
   bounds checks / allocations a program's KIR contains) before any
   optimization claims; and `@budget`-style resource ceilings for
   the blockchain profile (gas analogue).
6. **Per-subsystem test density**: verifier fuzzing (corrupt KIR →
   verifier must refuse), lowering conformance per construct.

## 4. Features to implement differently

- **No self-hosting yet.** Blood's compiler-in-Blood is a maturity
  artifact, not a starting point. Krypton's TypeScript frontend is a
  feature (zero-dependency, runs anywhere Node runs); keep it until
  the language is stable enough to bootstrap against.
- **No assembly backends.** LLVM + C11 cover Krypton's targets;
  Cranelift completion (real codegen, not the frozen protocol) is
  the credible third backend. Handwritten asm generators would
  multiply ABI risk without evidence of need.
- **No wire-format-first IR.** Blood serializes BIR for its
  incremental store from day one; Krypton should first prove KIR as
  an in-memory verified layer with a stable *text* dump for tests,
  and add binary serialization only when incremental compilation
  (Stage 6+) needs it.
- **Effects as profiles + declarations, not a service-layer
  framework.** Blood's `provide`/layer wiring is powerful but heavy;
  Krypton's profiles (standard/secure/blockchain/embedded/wasm)
  plus `needs { … }` annotations on functions give the same
  enforcement with less machinery.
- **Overflow policy stays language-defined wrapping** (documented,
  tested across engines) rather than per-function `@overflow`
  modes — for now. A future `checked` arithmetic profile is the
  blockchain-relevant knob.

## 5. Architectural risks

- **KIR that backends ignore.** If C/LLVM keep emitting from AST,
  KIR becomes decorative. Mitigation (this milestone): KIR
  verification is a mandatory gate in `emitC`/`emitLLVM`/CLI build
  paths; backend migration proceeds backend-by-backend with
  conformance tests proving identical output.
- **Verifier duplicating the checker.** If KIR verification
  re-implements full type/ownership rules, the two will drift.
  Mitigation: the verifier checks *IR-internal* invariants (types
  on instructions, SSA validity, CFG shape, signature/return
  agreement, explicit ownership-transition sanity); the semantic
  checker remains the single authority on source-level rules.
- **Lowering fidelity for the whole language.** Partials (e.g.
  concurrency ops) must lower explicitly — no construct may be
  silently dropped or approximated into different semantics.
- **Optimization without an evaluator.** Folding/CSE/DCE at KIR
  level are only trustworthy if an independent KIR interpreter or
  differential tests prove semantic preservation. Mitigation:
  ship only passes whose preservation is test-locked this milestone
  (constant folding of pure ops, block-local CSE, dead-code
  elimination), each with positive/negative tests.

## 6. Recommended implementation priorities (Krypton order)

1. **Stage 2 (this milestone): KIR core** — data model, lowering from
   the checked AST (all current constructs incl. v0.5.1 strings and
   concurrency ops), independent verifier as a codegen gate,
   constant folding + CSE + DCE, `emit-kir` text output, tests.
2. **Stage 3: deterministic destruction** on top of KIR `drop`
   instructions (exactly-once, LIFO, early-return paths); origin
   tracking upgrade in the checker.
3. **Stage 4: generics, `Option`/`Result`, refinement-lite** in the
   type system; `needs { … }` capability declarations.
   ✅ *Implemented*: checker monomorphization (clones are ordinary
   declarations in every engine), synthesized `Option`/`Result`
   structs + constructors, `i64[lo,hi]` refined integers checked at
   literal/conversion points in all engines (KIR stores `i64`),
   transitive `needs` enforcement (KRY6001–KRY6003) plus a
   `--capabilities` grant profile. Tests:
   `tests/generics.test.cjs`.
4. **Stage 5: backends consume KIR** (C first — it needs the least
   new machinery — then LLVM); real Cranelift codegen behind the
   frozen protocol.
   ✅ *C and LLVM done*: `emitC`/`emitLLVM` generate from verified
   KIR (`src/kirC.ts`, `src/kirLLVM.ts`); KIR carries `checkrange`
   refinement checks. Legacy AST generators dormant pending CI
   native LLVM confirmation. Cranelift codegen still pending a
   Rust toolchain environment.
5. **Stages 6–8: WASM target, blockchain/secure profiles with
   budgets, Guard-style static security checks** on KIR (the
   verifier is the natural home for capability enforcement).
6. **Stage 9: incremental store + tooling** (LSP over compiler APIs,
   package integrity) once KIR serialization exists.

Blood's lesson, in one line: *one verified intermediate
representation, ownership as its own checked layer, capabilities in
the signature* — Krypton adopts the principles, keeps its own
identity (TypeScript frontend, profile-based capabilities, C11 +
LLVM + Cranelift backends), and builds them in verifiable stages.
