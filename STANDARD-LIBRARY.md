# Standard library (v0.3 reality)

The v0.3 "standard library" is a set of built-in functions and
concurrency constructs available in every file, implemented by the
interpreter and the C backend (and, except where noted, the LLVM
backend). There is file-level module support via `import`
(declarations are merged across files; see LANGUAGE-SPEC.md §8), but
no packaged library modules yet beyond what a project writes itself
and references with the package manager.

## Implemented built-ins

| Built-in | Signature | Semantics | Notes |
|---|---|---|---|
| `say` | statement | print value + newline | keyword, not a function. Strings are written with their explicit byte length (never as a format string, never truncated at NUL bytes). |
| `len` | `len(string) -> i64`, `len([T; N]) -> i64` | string **byte** length (UTF-8 bytes); for arrays the fixed length `N` (compile-time constant) | borrows its argument (arrays through references too) |
| `chars` | `chars(string) -> i64` | number of Unicode **code points** | borrows its argument; unlike `len`, multi-byte code points count once |
| `slice` | `slice(string, i64) -> string`, `slice(string, i64, i64) -> string` | code-point substring `[a, b)`; the two-argument form runs to the end; an empty range yields `""` | borrows its argument; out-of-range bounds are KRY5007 in the interpreter and abort natively |
| `sha256` | `sha256(string) -> string` | lowercase hex SHA-256 digest (FIPS 180-4) | borrows its argument; **standard profile only** (KRY3101 in minimal); result is an owned allocation, freed when its owner is destroyed |
| `drop` | `drop(x) -> void` | destroy an owning value in place and consume the variable/place | argument must own heap storage (string, or struct/array containing one); Copy values, references, and `void` are rejected (KRY4015) |
| `abs` | `abs(i64)->i64`, `abs(f64)->f64` | absolute value | `abs` of the most-negative i64 wraps natively |
| `min`, `max` | two args of the same numeric type | smaller/larger argument; arguments evaluated once | same-type requirement is enforced (KRY3004) |
| `i64(x)`, `f64(x)` | numeric casts | `f64`→`i64` truncates toward zero; `i64`→`f64` converts | interpreter rejects non-finite→`i64` (KRY5004) |
| `spawn f(args)` | expression → `task` | start `f` as a new task/thread; arguments transferred by value | target must be a declared `void` function (KRY3030/KRY3006); references rejected (KRY4014); standard profile only; **C backend only in v0.3** (KRY3102 on LLVM) |
| `chan<T>()` | expression → `chan<T>` | create an unbounded FIFO channel | `T` ∈ {`i64`, `f64`, `bool`} (KRY3029); standard profile only |
| `send` | `send(chan<T>, T) -> void` | enqueue a value; never blocks | borrows the channel |
| `recv` | `recv(chan<T>) -> T` | dequeue the oldest value, blocking while empty | borrows the channel |
| `dup` | `dup(chan<T>) -> chan<T>` | another handle to the same channel | borrows its argument; handles are never freed in native code, so this is a pointer copy there |
| `join` | `join(task) -> void` | wait for a spawned task to finish | consumes the handle (KRY4001 on reuse) |
| `some` | `some(x) -> Option<T>` | wrap a value as a present option (`tag = 1`, `value = x`) | checker rewrites to a synthesized constructor; payload type inferred from `x` |
| `none` | `none() -> Option<T>` | absent option (`tag = 0`, dummy payload) | payload type comes from context (annotation/return/parameter); otherwise KRY3004 |
| `ok` / `err` | `ok(x) -> Result<T, E>`, `err(e) -> Result<T, E>` | success (`tag = 1`, `ok = x`) / failure (`tag = 0`, `err = e`) | the other payload type comes from the expected type |
| `isSome` / `isNone` | `(Option<T>) -> bool` | test `tag` | borrows the container |
| `isOk` / `isErr` | `(Result<T, E>) -> bool` | test `tag` | borrows the container |
| `unwrapOr` | `(Option<T>, T) -> T`, `(Result<T, E>, T) -> T` | payload if present, else the fallback | **consumes both arguments**; the unused side (container remainder/fallback) is destroyed per deterministic destruction |

All concurrency built-ins require the standard runtime profile
(KRY3101 under `--runtime minimal`). Scheduling/interleaving order
between tasks is unspecified; synchronize through channels.

SHA-256 is implemented from the FIPS 180-4 specification in
`runtime/krypton_runtime.c` and verified against known test vectors
(empty string and `"abc"`) in the test suite. No home-grown
cryptography is used, and no other cryptographic primitives exist in
the library yet.

## Runtime profiles

`--runtime minimal` / `--runtime standard` (aliases `--profile`)
select between two profiles, enforced identically by the checker,
the interpreter, and both native backends:

- **standard** (default): everything above. Native C builds link
  `runtime/krypton_runtime.c` (for `sha256`); concurrency builds
  also link pthreads (native builds only — the interpreter
  schedules tasks cooperatively on one thread).
- **minimal**: `sha256` and all concurrency constructs are rejected
  at compile time (KRY3101). `min`/`max`/`abs` are emitted as inline
  helpers in generated code, so a minimal-profile program builds
  and runs with **no runtime objects at all** (verified by a test
  that compiles the generated C without the runtime file).
  Intended for small/embedded programs that only need the core
  language.

Profile selection never changes the semantics of a program it
accepts; it only restricts which features are available.

## Planned modules (not implemented — do not use)

| Module area | Status |
|---|---|
| collections (arrays, maps, sets) | planned; needs heap types + drop semantics first |
| string operations (concat `+`/`+=`, `s[i]`, `slice`, `chars`) | implemented in v0.5.1; search/replace/split still planned |
| math beyond `abs`/`min`/`max` | planned |
| io / fs / path / process / time | planned; blocked on the runtime ABI design |
| network, TLS | planned (see CYBERSECURITY.md for the intended approach) |
| crypto beyond SHA-256 (KDFs, signatures, DRBG) | planned; only standardized, audited constructions |
| string/other channel element types, channel close/select | planned; v0.3 channels carry `i64`/`f64`/`bool` only |
| serialization, database, testing frameworks | planned (`krypton test` with `test_*` functions exists today) |
| blockchain, security tooling modules | planned; see BLOCKCHAIN-DEVELOPMENT.md / CYBERSECURITY.md |

Until a module exists in the checker and all backends, this document
will keep saying so.
