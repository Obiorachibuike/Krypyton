# Type system (v0.2)

Krypton is statically typed with local inference. Every expression
has a concrete type after checking; there is no dynamic typing and no
implicit conversion except the promotions below.

## Types

| Type | Meaning | Copy? |
|---|---|---|
| `i64` | signed 64-bit integer (wraps on overflow in native code) | Copy |
| `f64` | IEEE-754 double | Copy |
| `string` | owned byte string (UTF-8 source literals; `len` counts bytes) | Move-only |
| `bool` | `true`/`false` | Copy |
| `void` | no value (void functions only) | — |
| `number` | legacy annotation, `let`/`const` only: accepts `i64` or `f64`, variable takes the inferred concrete type | — |

## Inference and promotion

- Literals: integers → `i64`, decimals/exponents → `f64`.
- Arithmetic (`+ - * /`) on two numerics: `f64` if either side is
  `f64`, else `i64`. `%` requires both sides `i64`.
- Comparisons yield `bool`; ordering requires numerics, equality
  requires numerics, two strings, or two bools.
- `&&`/`||` require `bool` operands and short-circuit; `!` requires
  `bool`; unary `-` requires a numeric.
- Annotations must match exactly (KRY3004), except legacy `number`
  as described above. There is **no implicit int→float conversion**
  in assignments, arguments, or returns: use `f64(x)` / `i64(x)`
  (truncation toward zero) explicitly. This is deliberate: silent
  numeric conversion is a common source of precision bugs.
- Using a `void` value where a value is required is KRY3014.
- Literal division/modulo by zero is rejected at compile time
  (KRY3005); this does not extend to variable divisors (see
  LANGUAGE-SPEC §7).

## Functions

Signatures are registered before bodies are checked, so forward
references and recursion work. Parameters are owned mutable
variables. Arguments are checked exactly against parameter types
(KRY3004) and arity (KRY3007). A non-void function must return a
value of the declared type on every path (KRY3008/KRY3012); the
checker proves this with a simple "definitely returns" analysis over
return statements, if/else, and blocks (loops never count, since
they may execute zero times).

## Built-in function typing

`len(string) -> i64`, `sha256(string) -> string` (both borrow their
argument), `abs`/`min`/`max` preserve their numeric argument type(s)
(`min`/`max` require both arguments to have the same numeric type),
and `i64(x)`/`f64(x)` casts. Built-in names cannot be redefined
(KRY3017) or shadowed by variables/parameters (KRY3003).

## Error model

There are no user-defined error types in v0.2. Failures are compile
errors (with codes and locations) or, in the interpreter, runtime
`KryptonError`s (division by zero KRY5001, recursion limit KRY5002,
non-finite cast KRY5004). A `Result`/`Option`-style error model is
planned with the standard library; see ROADMAP.md.
