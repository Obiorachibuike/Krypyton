# Type system (v0.4)

Krypton is statically typed with local inference. Every expression
has a concrete type after checking; there is no dynamic typing and no
implicit conversion except the promotions below.

## Types

| Type | Meaning | Copy? |
|---|---|---|
| `i64` | signed 64-bit integer (wraps modulo 2^64 on overflow in all engines) | Copy |
| `f64` | IEEE-754 double | Copy |
| `string` | owned length-aware UTF-8 byte string (`len` counts bytes; `chars` counts code points; embedded NULs preserved) | Move-only |
| `bool` | `true`/`false` | Copy |
| `void` | no value (void functions only) | — |
| `number` | legacy annotation, `let`/`const` only: accepts `i64` or `f64`, variable takes the inferred concrete type | — |
| `struct Name` | user record type; fields are concrete types (no reference fields in v0.3, KRY4012) | Copy iff all fields are Copy |
| `enum Name` | user unit-enum type (no payloads in v0.3) | Copy |
| `&T` | shared reference to a place of type `T` | Copy |
| `&mut T` | mutable (exclusive) reference to a place of type `T` | Move-only |
| `[T; N]` | fixed-size array, `1 ≤ N ≤ 1000000`, `T` any non-`void` type (KRY3031); nests | Copy iff `T` is Copy |
| `chan<T>` | channel handle; `T` ∈ {`i64`, `f64`, `bool`} (KRY3029) | Move-only |
| `task` | handle returned by `spawn`; consumed by `join` | Move-only |

## Inference and promotion

- Literals: integers → `i64`, decimals/exponents → `f64`.
- Arithmetic (`+ - * /`) on two numerics: `f64` if either side is
  `f64`, else `i64`. `%` requires both sides `i64`. `+` (and
  compound `+=`) on two strings concatenates (v0.5.1); other
  arithmetic on strings is KRY3002.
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
- An array literal `[a, b, c]` has type `[T; 3]` where `T` is the
  elements' common type; mixed element types are KRY3004 and an
  empty literal is KRY3031. Indexing `arr[i]` requires an array
  (KRY3002 otherwise) and an `i64` index (KRY3004), and has the
  element type through references as well as owned arrays.
  Assigning to `arr[i]`, fields of elements (`arr[i].x`), and
  borrowing elements (`&mut arr[i]`) all work as places; moving a
  non-Copy element out is KRY4011. A struct containing an array
  field whose element (transitively) contains the struct itself is
  rejected as infinitely sized (KRY3020).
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

`len(string) -> i64` (byte length), `chars(string) -> i64` (code-point
count), `slice(string, i64[, i64]) -> string` (code-point range),
`len([T; N]) -> i64` (the
fixed length `N`, also through a reference), `sha256(string) ->
string` (both string built-ins borrow their argument),
`abs`/`min`/`max` preserve their numeric argument type(s)
(`min`/`max` require both arguments to have the same numeric type),
the casts `i64(x)`/`f64(x)`, and the concurrency built-ins
`send(chan<T>, T) -> void`, `recv(chan<T>) -> T`, `dup(chan<T>) ->
chan<T>` (all borrowing their channel argument) and
`join(task) -> void` (consuming the handle). Built-in names cannot
be redefined (KRY3017) or shadowed by variables/parameters (KRY3003).

## Error model

User-defined error types are not supported yet, but the built-in
`Result<T, E>` (Stage 4) is the error-handling vehicle: return
`err(...)` for failures and `ok(...)` for successes, branch with
`isOk`/`isErr`, and extract with `unwrapOr` or the `.ok`/`.err`
fields. Failures otherwise are compile errors (with codes and
locations) or, in the interpreter, runtime `KryptonError`s
(division by zero KRY5001, recursion limit KRY5002, non-finite
cast KRY5004, deadlock KRY5005, array index out of bounds KRY5006,
refined-range violation KRY5008).
