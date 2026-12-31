# Error codes

Every user-facing diagnostic has the form
`KRYdddd at line:column: message` (warnings use `KRYW001`).
The CLI never prints a raw stack trace for these.

## Internal

| Code | Meaning |
|---|---|
| KRY0001 | Internal compiler error (unexpected failure; report with version + input) |

## Lexer (1000s)

| Code | Meaning |
|---|---|
| KRY1001 | Unexpected character (including a lone `&`/`|` with a hint) |
| KRY1002 | Unterminated string literal |
| KRY1003 | Unsupported escape sequence in a string |

## Parser / CLI usage (2000s)

| Code | Meaning |
|---|---|
| KRY2001 | Syntax error (also CLI argument errors, reported at 1:1) |
| KRY2002 | Cannot read the source file |
| KRY2003 | Refusing to overwrite an existing project file (`new`/`init`) |
| KRY2004 | `krypton test` found no `test_*` functions |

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

## Ownership (4000s)

| Code | Meaning |
|---|---|
| KRY4001 | Use of a moved value (see OWNERSHIP-AND-BORROWING.md) |

## Runtime — interpreter (5000s)

| Code | Meaning |
|---|---|
| KRY5001 | Division/modulo by zero at run time |
| KRY5002 | Interpreter recursion limit exceeded |
| KRY5003 | Internal runtime invariant violated (should be unreachable for checked programs) |
| KRY5004 | Cast of a non-finite `f64` to `i64` |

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
