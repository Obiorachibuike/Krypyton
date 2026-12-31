# Standard library (v0.2 reality)

There is no module/import system yet, so the "standard library" in
v0.2 is a small set of built-in functions available in every file,
implemented identically by the interpreter, the LLVM backend, and
the C backend (native implementations link `runtime/krypton_runtime.c`).

## Implemented built-ins

| Built-in | Signature | Semantics | Notes |
|---|---|---|---|
| `say` | statement | print value + newline | keyword, not a function. Strings are printed with a `%s` format in native code, never as the format string. |
| `len` | `len(string) -> i64` | byte length (UTF-8 bytes, matching C `strlen`) | borrows its argument |
| `sha256` | `sha256(string) -> string` | lowercase hex SHA-256 digest (FIPS 180-4) | borrows its argument; result is a runtime allocation that v0.2 does not free (documented leak per call) |
| `abs` | `abs(i64)->i64`, `abs(f64)->f64` | absolute value | `abs` of the most-negative i64 wraps natively |
| `min`, `max` | two args of the same numeric type | smaller/larger argument; arguments evaluated once | same-type requirement is enforced (KRY3004) |
| `i64(x)`, `f64(x)` | numeric casts | `f64`→`i64` truncates toward zero; `i64`→`f64` converts | interpreter rejects non-finite→`i64` (KRY5004) |

SHA-256 is implemented from the FIPS 180-4 specification in
`runtime/krypton_runtime.c` and verified against known test vectors
(empty string and `"abc"`) in the test suite. No home-grown
cryptography is used, and no other cryptographic primitives exist in
the library yet.

## Runtime profiles

The backend API carries a `runtime: "minimal" | "standard"` option
from v0.1. In v0.2 the CLI always links the standard C runtime
helpers; the profile does not yet change linking behaviour, and
profile selection never changes language semantics. A real minimal
profile (no SHA-256, no helpers beyond what is referenced) is
planned once there is a module system to make inclusion selective.

## Planned modules (not implemented — do not use)

| Module area | Status |
|---|---|
| collections (arrays, maps, sets) | planned; needs heap types + drop semantics first |
| string operations beyond `len`/equality (concat, slicing, search) | planned; needs owned-string allocation rules |
| math beyond `abs`/`min`/`max` | planned |
| io / fs / path / process / time | planned; blocked on the runtime ABI design |
| network, TLS | planned (see CYBERSECURITY.md for the intended approach) |
| crypto beyond SHA-256 (KDFs, signatures, DRBG) | planned; only standardized, audited constructions |
| concurrency / sync / async | planned; needs the thread-safety analysis |
| serialization, database, testing frameworks | planned (`krypton test` with `test_*` functions exists today) |
| blockchain, security tooling modules | planned; see BLOCKCHAIN-DEVELOPMENT.md / CYBERSECURITY.md |

Until a module exists in the checker and all backends, this document
will keep saying so.
