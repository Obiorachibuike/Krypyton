# Error codes

Every user-facing diagnostic has the form
`KRYdddd at line:column: message` (warnings use `KRYW001`).
The CLI never prints a raw stack trace for these.

## Internal

| Code | Meaning |
|---|---|
| KRY0001 | Internal compiler error (unexpected failure; report with version + input) |
| KRY0002 | Internal error: KIR verification failed before code generation (bug in the compiler; invalid IR never produces native code) |

## Lexer (1000s)

| Code | Meaning |
|---|---|
| KRY1001 | Unexpected character (a lone `|` gets a hint suggesting `||`) |
| KRY1002 | Unterminated string literal |
| KRY1003 | Unsupported escape sequence in a string (supported: `\\n \\t \\r \\0 \\" \\\\`) |
| KRY1004 | Source file is not valid UTF-8 (strict decode; no replacement characters are substituted) |

## Parser / CLI usage (2000s)

| Code | Meaning |
|---|---|
| KRY2001 | Syntax error (also CLI argument errors, reported at 1:1) |
| KRY2002 | Cannot read the source file |
| KRY2003 | Refusing to overwrite an existing project file (`new`/`init`) |
| KRY2004 | `krypton test` found no `test_*` functions |
| KRY2005 | Import problems: missing imported file, unreadable import, import cycle; also unresolved imports reaching the checker without the file loader |
| KRY2006 | Package-manager problems: missing/malformed `krypton.toml`, audit mismatches, invalid dependency operations |

## Semantic / type checker (3000s)

| Code | Meaning |
|---|---|
| KRY3001 | Unknown variable |
| KRY3002 | Operator/type mismatch (e.g. arithmetic on non-numerics, `%` on floats, comparing incompatible types) |
| KRY3003 | Duplicate declaration, or a name conflicting with a function/built-in |
| KRY3004 | Type mismatch in annotation, assignment, argument, or built-in call; also ambiguous legacy `number` in parameter/return position |
| KRY3005 | Literal division/modulo by zero |
| KRY3006 | Unknown function |
| KRY3007 | Wrong number of call arguments |
| KRY3008 | Return-statement errors (outside a function, value in void function, wrong type, missing value) |
| KRY3009 | Assignment to a `const` variable |
| KRY3012 | Non-void function does not return on every path |
| KRY3014 | Void value used where a value is required |
| KRY3015 | Assignment to an unknown variable |
| KRY3016 | Duplicate parameter name |
| KRY3017 | Duplicate function, redefinition of a built-in, or reserved name `main` |
| KRY3018 | Unary operator operand has the wrong type |
| KRY3019 | `if`/`while` condition is not `bool` |
| KRY3020 | Struct recursively contains itself by value |
| KRY3021 | Struct literal names an unknown struct |
| KRY3022 | Access to an unknown struct field |
| KRY3023 | Struct literal errors (missing or duplicate field) |
| KRY3024 | `say` on a value that cannot be printed (structs, references, channels, tasks) |
| KRY3025 | Match/enum errors: unknown variant, or pattern from the wrong enum |
| KRY3026 | `match` subject is not an enum value |
| KRY3027 | Duplicate match arm (same variant twice, or two wildcards) |
| KRY3028 | Non-exhaustive `match` (variants missing and no wildcard); also an enum declared with no variants |
| KRY3029 | Channel element type is not `i64`, `f64` or `bool` |
| KRY3030 | Spawned function must return `void` in v0.3 |
| KRY3031 | Invalid array type or literal: length < 1 or > 1000000, `void` element type, or empty literal with no element type |
| KRY3101 | Built-in/feature not part of the minimal runtime profile (e.g. `sha256`, `spawn`, channels; rebuild with `--runtime standard`) |
| KRY3102 | Concurrency (`spawn`, channels, `send`/`recv`/`join`/`dup`) is not supported by the LLVM backend in v0.3 (use `--backend c`) |

## Ownership / borrowing (4000s)

See OWNERSHIP-AND-BORROWING.md for the full rule set.

| Code | Meaning |
|---|---|
| KRY4001 | Use of a moved value |
| KRY4002 | Cannot create a shared borrow because the value is mutably borrowed |
| KRY4003 | Cannot create a mutable borrow because the value is already borrowed |
| KRY4004 | Cannot move a value because it is borrowed |
| KRY4005 | Cannot assign to a value because it is borrowed |
| KRY4006 | Cannot use a value because it is mutably borrowed |
| KRY4007 | Cannot write through a shared reference (or create `&mut` through one) |
| KRY4008 | Use of a mutable reference after it was moved |
| KRY4009 | Cannot create a mutable borrow of an immutable (`const`) variable |
| KRY4010 | Dangling reference: returning a reference to a local value |
| KRY4011 | Moving a field out of a struct value, out of a borrowed value, out of a dereference, or moving a non-Copy element out of an array |
| KRY4012 | Struct field has a reference type (not supported in v0.3) |
| KRY4013 | Invalid assignment/borrow target (including borrowing a reference variable itself; use `&*r`; string elements are immutable — `s[i] = ...` is rejected) |
| KRY4014 | Passing a reference to a spawned task (borrowed data may not cross threads) |
| KRY4015 | `drop(x)` on a value that owns nothing (Copy type, reference, or `void`); `drop` requires an owning value (a string, or a struct/array containing one) |
| KRY4016 | Integer literal outside a refined range `i64[lo,hi]` at a declaration, assignment, return, call argument, or struct/array element (compile time; non-literal values are range-checked at run time, KRY5008) |

## Runtime — interpreter (5000s)

| Code | Meaning |
|---|---|
| KRY5001 | Division/modulo by zero at run time |
| KRY5002 | Interpreter recursion limit exceeded |
| KRY5003 | Internal runtime invariant violated (should be unreachable for checked programs) |
| KRY5004 | Cast of a non-finite `f64` to `i64` |
| KRY5005 | Interpreter deadlock: all tasks blocked on channel receive/join with no possible progress (native builds would block instead) |
| KRY5006 | Array index out of bounds at run time (negative or ≥ length); native builds abort instead |
| KRY5007 | String code-point index/slice out of bounds at run time; native builds abort instead |
| KRY5008 | Integer value outside its refined range `i64[lo,hi]` converts into that type at run time (native builds abort with the same diagnostic) |

## Capabilities (6000s)

`needs { ... }` declarations and the `--capabilities` grant profile.
Known capability names: `io`, `hash`, `thread`, `fs`, `net`, `time`,
`env`, `rand` (`io`/`hash`/`thread` gate built-ins today; the rest are
reserved for stdlib modules). Enforcement is transitive: a callee's
effective capabilities are its declared needs plus everything its
callees use.

| Code | Meaning |
|---|---|
| KRY6001 | A function uses a capability (builtin or via a call) that it does not declare in its `needs { ... }` clause |
| KRY6002 | An effective capability is required but not granted by the active capability profile (`--capabilities` / `CheckOptions.capabilities`) |
| KRY6003 | Unknown capability name in a `needs { ... }` clause |

## Backends / toolchain (9000s)

| Code | Meaning |
|---|---|
| KRY9001 | Cranelift backend not available yet |
| KRY9002 | Required build tool (`clang`/`cc`) could not be started |
| KRY9003 | C runtime source not found (compiler run outside a Krypton checkout) |

## Warnings

| Code | Meaning |
|---|---|
| KRYW001 | Unused variable or parameter (names starting with `_` are exempt) |
