# Smart contracts in Krypton — design status

**Status: design direction only. There is no smart-contract target,
compiler mode, ABI, deployment tooling, or execution environment in
v0.2, and compiling a Krypton program today produces an ordinary
native executable — never a contract. A program that compiles is
not thereby secure, on any chain.**

This document records the requirements any future contract support
must meet before it may be announced, so that the design constraints
are settled before code exists.

## Required execution model (prerequisites, all currently missing)

1. A deterministic, sandboxable target (WebAssembly is the leading
   candidate) with a specified, versioned runtime profile:
   no ambient I/O, no wall-clock or randomness oracles except
   through explicit host interfaces, and total resource metering
   (gas-like accounting) enforced by the runtime, not by goodwill.
2. Explicit-width integer arithmetic with **checked** overflow
   semantics (the current wrapping `i64` will not be reused for
   contract arithmetic), plus defined division-by-zero behaviour.
3. A storage model with an explicit layout that is part of the
   contract's interface, versioning rules for upgrades, and
   deterministic serialization (ABI) generated from the checked AST.
4. A transaction context type (caller, value, origin) that cannot
   be forged by contract code, and an event/log facility whose
   ordering is specified.
5. Contract-to-contract calls only through generated, type-checked
   interfaces with explicit value transfer, so "unchecked external
   call" is unrepresentable rather than merely warned about.

## Required static analyses (before any release claims them)

- Reentrancy guards / effects analysis for state-changing external
  calls; checks-effects-interactions ordering assistance.
- Access-control linting: state-mutating entry points must declare
  an authority check; missing checks are errors in contract mode.
- Arithmetic-over-range analysis on top of checked arithmetic.
- Signature-replay resistance: domain separation and nonce/chain
  binding required in the signing helpers, never left to callers.
- No insecure randomness: contract code gets no randomness source
  except a documented commit–reveal / VRF host interface.
- Storage-layout and initialization-order checks; front-running
  guidance for ordering-sensitive operations.
- Denial-of-service limits: bounded loops/storage growth enforced
  by metering, with diagnostics when a bound cannot be proven.

Each analysis must ship with positive and negative tests (valid
contracts compile; each vulnerability class has a program that must
be rejected), in the same release that first mentions it.

## Testing and deployment (planned prerequisites)

Deterministic local chain simulator with controllable caller/value/
block context, property-style tests over arithmetic, fork-style
state assertions, generated ABI artefacts, and deployment tooling
that refuses to deploy artefacts whose checks were skipped. Until
that toolchain exists and is tested, Krypton smart-contract support
should be described exactly as it is here: planned, with the
requirements written down.
