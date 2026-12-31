# Type system (v0.3)

Krypton is statically typed with local inference. Every expression
has a concrete type after checking; there is no dynamic typing and no
implicit conversion except the promotions below.

## Types

| Type | Meaning | Copy? |
|---|---|---|
| `i64` | signed 64-bit integer (wraps modulo 2^64 on overflow in all engines) | Copy |
| `f64` | IEEE-754 double | Copy |
| `string` | owned byte string (UTF-8 source literals; `len` counts bytes) | Move-only |
| `bool` | `true`/`false` | Copy |
| `void` | no value (void functions only) | — |
| `number` | legacy annotation, `let`/`const` only: accepts `i64` or `f64`, variable takes the inferred concrete type | — |
| `struct Name` | user record type; fields are concrete types (no reference fields in v0.3, KRY4012) | Copy iff all fields are Copy |
| `enum Name` | user unit-enum type (no payloads in v0.3) | Copy |
| `&T` | shared reference to a place of type `T` | Copy |
| `&mut T` | mutable (exclusive) reference to a place of type `T` | Move-only |
| `chan<T>` | channel handle; `T` ∈ {`i64`, `f64`, `bool`} (KRY3029) | Move-only |
| `task` | handle returned by `spawn`; consumed by `join` | Move-only |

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
  LANGUAGE-SPEC §10).
- `&place` has type `&T` and `&mut place` has type `&mut T`, where
  `T` is the place's type. Dereferencing `*r` has the pointee type.
  Field access `place.field` has the declared field type, through
  references as well as owned structs.
- `chan<T>()` has type `chan<T>`; `spawn f(args)` has type `task`
  (the target must be a `void` function, KRY3030; reference
  arguments are rejected, KRY4014).
- `match` requires an `enum:` subject (KRY3026) and exhaustiveness
  over its variants unless a wildcard arm is present (KRY3028).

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
the casts `i64(x)`/`f64(x)`, and the concurrency built-ins
`send(chan<T>, T) -> void`, `recv(chan<T>) -> T`, `dup(chan<T>) ->
chan<T>` (all borrowing their channel argument) and
`join(task) -> void` (consuming the handle). Built-in names cannot
be redefined (KRY3017) or shadowed by variables/parameters (KRY3003).

## Error model

There are no user-defined error types in v0.3. Failures are compile
errors (with codes and locations) or, in the interpreter, runtime
`KryptonError`s (division by zero KRY5001, recursion limit KRY5002,
non-finite cast KRY5004, deadlock KRY5005). A `Result`/`Option`-style
error model is planned with the standard library; see ROADMAP.md.
