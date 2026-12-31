# Blockchain development in Krypton — design status

**Status: design only, with one shipped primitive.** As of v0.3
there is no blockchain node, wallet, P2P layer, RPC service, or
consensus code in Krypton, and none should be claimed. What exists
today that blockchain work will build on:

- A statically typed, compiled language with an ownership and
  borrowing checker (moves/borrows are verified at compile time;
  see OWNERSHIP-AND-BORROWING.md).
- `sha256(string) -> string` (FIPS 180-4 SHA-256) implemented from
  the specification in the shared C runtime and in the interpreter,
  testable against known vectors (`examples/sha256.kr`). Hashing is
  a necessary building block for block/transaction identifiers, but
  it is not a blockchain library: there are no byte-array types, no
  serialization format, no key handling, and no signatures yet.

## Intended directions (in dependency order)

1. **Byte buffers and serialization** (`bytes` types, fixed-width
   integer encoding, canonical hashing inputs) as standard-library
   modules, with the ownership/drop semantics they require.
2. **Cryptographic primitives** from standardized, audited
   constructions only: hashes at multiple widths where a protocol
   requires them, key derivation, and signature schemes via audited
   implementations — never invented algorithms, and never key
   material handled by generated code without an explicit secret
   type and zeroization story.
3. **Deterministic execution profile**: a WASM (or equivalent
   sandboxable) target where execution is deterministic, resource-
   metered, and capability-restricted — the only profile permitted
   for smart contracts (see SMART-CONTRACTS.md). Native builds are
   for nodes/tools, not for untrusted contract code.
4. **Node infrastructure libraries**: peer networking, block and
   transaction validation, storage, RPC — only after 1–3 exist, and
   each behind the security review described in CYBERSECURITY.md.
   Krypton does not assume a particular chain's VM, account model,
   or consensus; chain-specific work belongs in modular libraries,
   not in the language core.

## Security posture for this track

- Compile-time ownership checks are a complement to, never a
  substitute for, protocol-level verification (signature checks,
  replay protection, access control) — those belong to the chain
  libraries and must be tested against chain test vectors.
- Resource metering and deterministic arithmetic (explicit-width
  integers with checked overflow) are prerequisites for any
  contract-facing work; the current wrapping `i64` semantics are
  explicitly **not** contract-grade arithmetic.
- No code in this repository is blockchain software today. Anyone
  describing Krypton as supporting smart contracts or nodes in v0.3
  is overstating the implementation.
