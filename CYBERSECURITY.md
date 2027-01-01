# Cybersecurity direction and current security properties

Krypton is intended to be suitable for building **defensive**
security software: network security tools, packet/log analysis,
authentication and authorization services, secure system utilities,
vulnerability assessment, binary inspection, incident-response and
forensics tooling, and security automation for authorized testing,
defense, and research. No offensive/exploit capability is part of
the language design.

## What exists in v0.3

Language/toolchain properties (verified by the test suite):

- **No unsafe surface**: no raw pointers, manual allocation/free,
  indexing, or `unsafe` blocks; buffer overflow, use-after-free,
  and double-free have no syntax in safe code. Ownership moves and
  borrowing are checked (KRY4001–KRY4015: conflicting borrows,
  use-after-move, write-through-shared, dangling references,
  cross-thread references, invalid `drop`) and `const` is enforced
  (KRY3009). Deterministic destruction covers owned string/struct/
  array values; channels and spawn packs still leak natively — see
  OWNERSHIP-AND-BORROWING.md for the precise, limited claim.
- **Format-string bug fixed**: `say` on a string uses `"%s\n"` as
  the printf format in native code; user-controlled `%` sequences
  are data, tested explicitly (`say "%s %d %%n"`).
- **Integer safety rails**: literal division by zero is a compile
  error (KRY3005); the interpreter raises on variable division by
  zero (KRY5001). Native variable division by zero remains
  undefined behaviour — documented, and a known gap.
- **Compiler robustness against untrusted source**: the lexer/parser
  are total on arbitrary input (seeded fuzz smoke tests assert only
  coded `KryptonError` diagnostics surface), nesting depth is
  bounded, and no diagnostic includes a stack trace, environment
  data, or secrets. Build commands spawn compilers with argument
  arrays (no shell), so hostile file names cannot inject commands.
- **Cryptography**: only standardized SHA-256 (FIPS 180-4), from the
  specification, with known-vector tests in both engines. No
  invented algorithms; no other primitives yet.

## Planned (not implemented)

- Security standard-library modules: constant-time comparisons,
  KDFs and signatures from audited implementations, CSPRNG access
  with explicit entropy-failure errors, secure storage helpers,
  permission/path canonicalization helpers (path-traversal-safe
  joins), and TLS via audited stacks — each only with tests and,
  for crypto, published test vectors.
- Static security analyses for the compiler itself: integer-error
  and resource-exhaustion linting, unsafe-deserialization rejection
  by construction (no implicit object reconstruction), and deeper
  audit tooling for project dependencies (v0.3 ships a
  local-paths-only `krypton audit` plus lockfiles; registries and
  vulnerability databases do not exist yet).
- Binary-inspection and log-analysis example tools, written in
  Krypton, as the proving ground for the io/fs modules they need.

Until those modules exist and are tested, Krypton should be
described as a language with a hardened compiler and one audited
hash primitive — not as a cybersecurity platform.
