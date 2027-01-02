# Krypton Language Specification — v0.4

Status: describes the implemented v0.3.0 compiler. Anything marked
"planned" is not accepted by the compiler. The historical v0.1 draft
is preserved at `docs/LANGUAGE-SPEC-v0.1.md`.

## 1. Overview

Krypton is a statically typed, compiled language with Rust-inspired
ownership and borrowing. Programs are top-level statements plus
top-level declarations (`fn`, `struct`, `enum`, `import`). There are
no classes, generics, closures, arrays/collections, or `unsafe`
blocks in v0.3; the parser does not accept syntax the compiler
cannot execute. Concurrency is provided by `spawn` and typed
channels (§9).

## 2. Lexical rules

- Source files are UTF-8; extensions `.kr` (canonical), `.krypt`
  (accepted), and `.cbs` (legacy) are all read. Source bytes that
  are not valid UTF-8 are rejected (KRY1004) instead of being
  silently replaced.
- Identifiers: ASCII letter or `_`, followed by letters/digits/`_`.
- Comments: `#...` or `//...` to end of line.
- Numbers: decimal integers and floats, with optional exponent
  (`1.5`, `1e3`, `2.5e-2`). Integer literals are arbitrary precision
  in the lexer, but native `i64` execution wraps modulo 2^64; the
  interpreter's `bigint` values do not wrap (see §10).
- Strings: double-quoted; escapes `\\n \\t \\r \\0 \\" \\\\`. Strings
  are length-aware UTF-8 values (v0.5.1): embedded NUL bytes — written
  `\\0` or as a raw byte in the literal — are ordinary data and are
  preserved in every engine; they never truncate.
- Keywords: `let const say true false fn if else while return mut
  struct enum import match spawn`. `mut` is used in `&mut` borrowing
  syntax. `spawn` may not be used as an identifier.
- Semicolons are optional statement terminators.

## 3. Grammar (EBNF; * = added in v0.3, † = added in v0.4, ‡ = added in v0.5.1, § = added in Stage 4, ¶ = added in Stage 6b)

```ebnf
program       = { declaration | statement } EOF ;
declaration   = functionDecl | structDecl* | enumDecl* | implDecl¶ | importDecl* ;
functionDecl§ = "fn" identifier [ "<" identifier { "," identifier } ">" ]
                "(" [ param { "," param } ] ")"
                [ "->" type ] [ "needs" "{" [ cap { "," cap } ] "}" ] block ;
param         = identifier ":" type ;
structDecl*§  = "struct" identifier [ "<" identifier { "," identifier } ">" ]
                "{" field { "," field } "}" ;
enumDecl*     = "enum" identifier "{" variant { "," variant } "}" ;
importDecl*   = "import" string ";" ;
implDecl¶       = "impl" [ "<" identifier { "," identifier } ">" ] identifier
                  [ "<" identifier { "," identifier } ">" ] "{" methodDecl { methodDecl } "}" ;
methodDecl¶     = "fn" identifier
                  { "(" ")" | "(" receiver ")" | "(" param { "," param } ")" }
                  [ "->" type ] [ "needs" "{" [ cap { "," cap } ] "}" ] block ;
receiver¶       = "self" | "&" "self" | "&mut" "self" ;
statement     = declarationStmt | sayStmt | assignment | callStmt
              | ifStmt | whileStmt | returnStmt | matchStmt* | block ;
declarationStmt = ("let" | "const") identifier [ ":" type ] "=" expr [";"] ;
sayStmt       = "say" expr [";"] ;
assignment    = place ("="|"+="|"-="|"*="|"/="|"%=") expr [";"] ;
place         = identifier | place "." identifier† | place "[" expr "]"† | "*" place ;
callStmt      = call [";"] ;
ifStmt        = "if" expr block [ "else" block ] ;
whileStmt     = "while" expr block ;
returnStmt    = "return" [ expr ] [";"] ;
matchStmt*    = "match" expr "{" matchArm { matchArm } "}" ;
matchArm*     = ( identifier "." identifier | "_" ) "=>" block ;
block         = "{" { statement } "}" ;
type          = primitive | identifier | "&" type | "&mut" type | chanType* | arrayType† ;
chanType*     = "chan" "<" type ">" ;
arrayType†    = "[" type ";" number "]" ;
expr          = logicalOr ;
logicalOr     = logicalAnd { "||" logicalAnd } ;
logicalAnd    = equality { "&&" equality } ;
equality      = comparison { ("==" | "!=") comparison } ;
comparison    = additive { ("<"|"<="|">"|">=") additive } ;
additive      = multiplicative { ("+"|"-") multiplicative } ;
multiplicative= unary { ("*"|"/"|"%") unary } ;
unary         = ("-" | "!" | "*") unary | borrow | postfix ;
borrow*       = ("&" | "&mut") unary ;   (* operand must be a place *)
postfix       = primary { "." identifier [ "(" [ expr { "," expr } ] ")" ]¶ | "[" expr "]"† | "(" [ expr { "," expr } ] ")" } ;
primary       = number | string | "true" | "false" | identifier
              | structLiteral* | spawnExpr* | chanCreate* | arrayLiteral† | "(" expr ")" ;
arrayLiteral† = "[" expr { "," expr } "]" ;
structLiteral*= identifier "{" fieldInit { "," fieldInit } "}" ;
fieldInit*    = identifier ":" expr ;
spawnExpr*    = "spawn" identifier "(" [ expr { "," expr } ] ")" ;
chanCreate*   = "chan" "<" type ">" "(" ")" ;
```

Only named functions (user `fn`s or built-ins) and methods can be called; a
postfix `.name(args)` after any receiver expression is a *method call*
(§6.4) and desugars before running/compile time, so the text above does
not limit what `(` may follow a `.`.
Functions, structs, and enums exist only at the top level. The name
`main` is reserved for the synthesized program entry point and
cannot be declared as a function; `task` is reserved as a type name
for spawned-task handles (KRY3017).

- `+` and `+=` on strings, `s[i]` string indexing, and the built-ins
  `chars`/`slice` are v0.5.1 additions (‡); they reuse the postfix
  index and call syntax above and add no new tokens.

## 4. Types

Concrete types are `i64`, `f64`, `string`, `bool`, and `void`, plus:

- user `struct` and `enum` types by name;
- fixed-size arrays `[T; N]` where `N` is a decimal integer literal
  with `1 <= N <= 1000000` and `T` is any non-`void` type (KRY3031);
  arrays nest (`[[i64; 2]; 3]`) and may appear as struct fields,
  parameters, and return types;
- references `&T` (shared) and `&mut T` (mutable/exclusive);
- channels `chan<T>` where `T` is `i64`, `f64`, or `bool` (KRY3029);
- `task`, the handle returned by `spawn`;
- **generic types** (§4.1): user `struct` templates and the built-in
  `Option<T>` / `Result<T, E>` containers, instantiated with concrete
  type arguments (`Pair<i64>`, `Option<string>`);
- **refined integers** (§4.2): `i64[lo,hi]` bounded integers.

`number` is a legacy annotation accepted only on `let`/`const`
declarations, where it accepts an `i64` or `f64` initializer and the
variable then has that concrete type. Using `number` as a parameter
or return type is an error (KRY3004) asking for `i64` or `f64`.
See [TYPE-SYSTEM.md](TYPE-SYSTEM.md) for inference, Copy rules, and
conversion rules.

### 4.1 Generics, Option, Result

Functions and structs may declare type parameters
(`fn id<T>(x: T) -> T`, `struct Pair<T> { first: T, second: T }`).
Calls and struct literals may give explicit type arguments
(`id<i64>(42)`, `Pair<i64> { first: 1, second: 2 }`) or leave them to
be inferred from the arguments/fields. The checker monomorphizes:
each concrete instantiation is compiled as its own ordinary
declaration, so generic code has no run-time representation cost
and no dynamic dispatch. A type parameter used as a value type is
`param:T` inside the declaring body; operations that need a
concrete type (arithmetic, comparison, `say`) on a bare `param:T`
are errors — monomorphized clones are re-checked concretely.

`Option<T>` and `Result<T, E>` are built-in generic structs with a
discriminator field `tag` (`1` for `some`/`ok`, `0` for
`none`/`err`), a payload field `value` (Option) or `ok`/`err`
(Result). Constructors `some(x)`, `none()`, `ok(x)`, `err(e)` build
them; `none()` (and `ok`/`err` payload selection by expected type)
takes its payload type from context — annotate a declaration,
return type, or parameter when inference has nothing to work from.
Predicates `isSome`/`isNone`/`isOk`/`isErr` borrow the container;
`unwrapOr(container, fallback)` consumes both arguments and yields
the payload when present, else the fallback.

### 4.2 Refinement-lite

`i64[lo,hi]` (decimal bounds, `lo <= hi`) is an integer type with a
statically declared range, usable wherever a concrete type is.
Storage and arithmetic are exactly `i64`. Converting a value into
a refined type is checked: integer literals are range-checked at
compile time (KRY4016); all other values are checked at run time
at the conversion point — declarations, assignments, call
arguments, returns, struct fields (interpreter KRY5008; native
builds abort). Refined types convert freely to/from `i64` (subject
to the check) and participate in integer arithmetic and `%` with
other integer types. `drop` on a refined integer is KRY4015 (it is
a Copy type).

## 5. Scope and functions

- Blocks introduce scopes; inner declarations may shadow outer ones,
  redeclaration in the same scope is KRY3003.
- A variable is not in scope in its own initializer.
- Function parameters are mutable variables owned by the callee.
- Functions may call functions declared later in the file (all
  signatures are registered before bodies are checked), and may
  recurse. Native recursion depth is bounded by the machine stack;
  the interpreter reports KRY5002 instead of crashing.
- A non-void function must return on every path (KRY3012); a return
  with a value is required exactly when the return type is non-void.
- Top-level statements run as the program body (`main`).
- A function may declare **capabilities** with a `needs { ... }`
  clause after its return type: `fn f() -> i64 needs { io } { ... }`.
  Inside such a function, uses that require a capability must be
  declared: `say` requires `io`, `sha256` requires `hash`,
  `spawn`/`chan<T>()`/`send`/`recv`/`join`/`dup` require `thread`
  (unlisted use is KRY6001). The requirement is transitive through
  calls: calling a function whose effective capabilities are not
  all declared is KRY6001 at the call site. Unknown capability
  names are KRY6003; known names are `io`, `hash`, `thread`, `fs`,
  `net`, `time`, `env`, `rand`. Functions without a `needs` clause
  are unchecked (legacy behaviour). Separately, the granted
  profile (`--capabilities` on the CLI, `CheckOptions.capabilities`
  in the API) restricts which effective capabilities any code may
  use at all (KRY6002); unset means all known capabilities granted.

## 6. Structs, enums, and match

- `struct Point { x: i64, y: i64 }` declares a record. Fields may not
  have reference types in v0.3 (KRY4012), may not be `void`, and a
  struct may not (transitively) contain itself by value (KRY3020).
- Values are constructed with struct literals
  `Point { x: 3, y: 4 }` (KRY3021/KRY3022/KRY3023 for unknown struct,
  unknown field, and missing/duplicate fields). Fields are accessed
  with `place.field`; moving a non-Copy field out of a struct is
  rejected (KRY4011) — move the whole value, or copy Copy fields.
- `enum Dir { North, South, East, West }` declares a unit enum (no
  payloads in v0.3). Values are written `Dir.East`.
- `match` requires an enum subject (KRY3026). Arms name variants
  (`Dir.East => { ... }`) or use the wildcard `_` (`Enum._` is also
  accepted). Matches must be exhaustive unless a wildcard arm is
  present (KRY3028); duplicate arms are KRY3027.

### 6.4 Methods (Stage 6b)¶

- `impl Type { fn m(self) ... fn n(&self) ... fn o(&mut self) ...
  fn make(...) -> Type { ... } }` declares methods and associated
  functions on a struct or enum type. `impl`/`self` are contextual
  keywords (ordinary identifiers elsewhere). Generic impls repeat
  the type parameters: `impl Pair<T> { ... }` (KRY3003 on mismatch;
  an impl for a generic type that omits them is KRY3002). Methods may
  declare their own type parameters, `needs { ... }` capability
  clauses, and are monomorphized like generic functions.
- Call form: `value.method(args)`. The receiver kind decides how
  the value is passed: `self` moves it (KRY4001 on later use),
  `&self` borrows it shared, `&mut self` borrows it mutably —
  retuning `&mut Self` enables chaining (`c.inc().inc()`), with
  hand-checked reborrows. Calls on reference variables auto-deref
  (`r.get()`), associated functions are called on the type
  (`Person.new(...)`) and misdirected calls are KRY3022 with a
  hint, and a bare `value.method` (no call) also hints at the call
  form. Duplicate methods are KRY3017; `impl` for an unknown type
  is KRY3002.
- Semantically a method is an ordinary function whose first
  parameter is the receiver (`Person__greet`); the checker rewrites
  every method call to a plain call, so the interpreter, KIR, and
  both backends see no new node kind. Methods on an enum may
  `match self` even under `&self` receivers.
- **Array methods** (built in, on `[T; N]`): `len()`, `is_empty()`,
  `contains(x)`, `index_of(x)` (−1 when absent), `count(x)`,
  `first()`/`last()` → `Option<T>`, `sum()` (i64/f64), `min()`/`max()`
  → `Option<T>` (i64/f64), `reverse()` (new array), `join(sep)`
  (`[string; N]` only), and the `&mut` methods `fill(x)` (Copy
  elements only — strings are rejected KRY3002), `swap(i, j)`,
  `sort()` (i64/f64, selection sort), and `rotate(k)` (left
  rotation, `k` normalized mod N; invented for Stage 6b). Element
  constraints are checked per method (KRY3002); arrays of
  type-parameter elements have no methods (KRY3002 — use the `len`
  builtin). Receivers may be any place or temporary expression:
  `grid[0].sum()`, `self.scores.sum()`.
- **String methods**: `len()`, `is_empty()`. A string literal
  receiver is rejected (KRY4013 — bind it to a variable first) so
  no method borrows a temporary.

## 7. Ownership and borrowing (summary)

Full rules: [OWNERSHIP-AND-BORROWING.md](OWNERSHIP-AND-BORROWING.md).

- **Copy types**: `i64`, `f64`, `bool`, enums, shared references
  (`&T`), and structs whose fields are all Copy. Using a Copy value
  copies it.
- **Move-only types**: `string`, `&mut T`, `chan<T>`, `task`, and
  structs with any move-only field. Using a move-only variable
  (assignment, by-value argument, return, struct storage) transfers
  it; later uses are KRY4001 until the variable is reassigned.
- **Borrowing**: `&place` creates a shared borrow, `&mut place` a
  mutable one. While a borrow is live (non-lexical lifetimes: the
  borrow ends at its last use), the owner may not be moved
  (KRY4004), assigned to (KRY4005), or used while mutably borrowed
  (KRY4006); conflicting borrows are KRY4002/KRY4003. Writing through
  a shared reference is KRY4007. Mutable references are move-only
  (KRY4008). `&mut` of a `const` variable is KRY4009. Returning a
  reference to a local is a dangling reference (KRY4010). Borrowing
  a reference variable itself is rejected — use `&*r` to reborrow
  its pointee (KRY4013).
- **Method receivers** follow exactly these rules: `self` moves,
  `&self` shares, `&mut self` mutably borrows (KRY4007 through
  shared references, KRY4001 after a by-value call). Array `&mut`
  methods (`sort`/`fill`/`swap`/`rotate`) obey the same rules on
  any place receiver.
- **Places**: assignment and borrowing targets are variables, field
  chains, and dereferences (`*r`). Rebinding a reference variable
  (`r = &other;`) writes the variable itself and is allowed; writing
  through it requires `&mut`.
- `let` variables are mutable; `const` variables reject assignment
  and `&mut` (KRY3009/KRY4009).

## 8. Modules

`import "path.kr";` (top level only) loads another source file
relative to the importing file. Only declarations (`fn`, `struct`,
`enum`) from the imported file are merged; its top-level statements
do not run. Each file is loaded once (diamond imports are fine);
cycles and missing files are KRY2005. Imports are resolved by the
CLI/`loadProgramFromFile`; checking an unresolved program directly
is also KRY2005. There is one flat namespace across merged files —
name collisions are ordinary duplicate-declaration errors.

## 9. Concurrency

- `let t: task = spawn worker(args);` starts `worker` as a new task.
  In native C builds the task is a real OS thread; in the interpreter
  it is a cooperatively scheduled task with identical channel
  semantics. Scheduling/interleaving order is **unspecified**;
  correct programs synchronize through channels and must not depend
  on interleaving.
- The spawned function must return `void` (KRY3030) and must be a
  declared function (not a built-in, KRY3006). Arguments are
  evaluated in the spawner and transferred by value: non-Copy
  arguments are moved (the spawner's variable becomes unusable,
  KRY4001). References may not be passed to spawned tasks (KRY4014).
  Send results back over a channel.
- `chan<T>()` creates a channel (`T` ∈ `i64`/`f64`/`bool`, KRY3029).
  A channel is a single unbounded FIFO queue. `send(c, v)` never
  blocks. `recv(c)` blocks while the queue is empty. `dup(c)`
  returns another handle to the same queue — the idiomatic way to
  give one side of a channel to a spawned task while keeping the
  other side in the spawner. Handles are move-only, so a transferred
  endpoint cannot be used by the spawner afterwards.
- `join(t)` blocks until the task finishes and consumes the handle
  (joining twice is KRY4001).
- In the interpreter, a program whose tasks can make no progress
  (everyone blocked on `recv`/`join`) fails with KRY5005 instead of
  hanging; native builds would block. Program exit does not wait
  for detached tasks in native builds — `join` what you spawn.
- The LLVM backend does not support concurrency constructs in v0.3
  (KRY3102); use `--backend c`. Concurrency is part of the standard
  runtime profile only (KRY3101 under `--runtime minimal`).

## 10. Semantics notes

- Integer arithmetic is two's-complement wrapping modulo 2^64 in
  **all** engines — this is defined language behaviour, not an
  accident of the backend: the interpreter wraps its `bigint`
  results (`BigInt.asIntN(64, …)`), the C backend is built with
  `-fwrapv`, and LLVM uses plain `add`/`sub`/`mul`. Overflow is
  therefore portable, though relying on it is still poor style.
- Integer division truncates toward zero; `%` is the matching
  remainder (sign of the dividend). Division by a literal zero is a
  compile-time error (KRY3005). Division by a variable zero throws
  KRY5001 in the interpreter; in native code it is undefined behaviour
  (typically a trap) — guard divisors in native builds. The one
  overflowing division, `INT64_MIN / -1`, wraps to `INT64_MIN` in
  the interpreter and traps natively: the remaining documented
  division-edge divergence.
- Mixed `i64`/`f64` arithmetic promotes to `f64`. There is no other
  implicit conversion; use the casts `i64(x)` (truncates toward zero)
  and `f64(x)`.
- `&&`/`||` short-circuit in all backends. Equality on strings
  compares byte contents (including any embedded NUL bytes).
- **Strings (v0.5.1)** are length-aware UTF-8 byte sequences with an
  explicit length in every engine — never bare NUL-terminated C
  strings — so embedded NULs survive printing, hashing, comparison,
  and concatenation. `len(s)` is the **byte** length; `chars(s)`
  counts Unicode code points. `s[i]` and `slice(s, a, b)` operate on
  **code points** (not grapheme clusters): `slice(s, a)` is
  `slice(s, a, chars(s))`, and an empty range yields `""`. `+`
  concatenates two strings and `+=` appends in place; operands are
  borrowed, and the result owns a fresh buffer. Reading `s[i]`
  yields the one-code-point string. An out-of-range code-point index
  or slice bound is KRY5007 in the interpreter and aborts the
  program in native builds. Strings are immutable places: writing
  `s[i] = ...` (or borrowing a single element) is rejected
  (KRY4013). `sha256(s)` hashes exactly the `len(s)` bytes.
- Array indexing is bounds-checked in every engine: an index `< 0`
  or `>= N` throws **KRY5006** in the interpreter and aborts the
  program in native builds (the C backend prints `Krypton runtime
  error: array index out of bounds` to stderr and calls `abort()`;
  the LLVM backend branches to `call void @abort()`). The check is
  emitted for every indexing operation, constant or not. `len(array)` is the fixed
  length `N`; `len(string)` remains the byte length.
- Array literals `[a, b, c]` infer `[T; 3]` from their elements and
  require a single element type (KRY3004); an empty literal has no
  element type and is rejected (KRY3031) — annotate the declaration
  and initialize differently if an empty collection is needed (none
  exists yet; see Planned). Moving a non-Copy element out of an
  array is rejected (KRY4011); Copy elements copy, and whole arrays
  move/copy as values.
- `say` prints a newline-terminated line: integers in decimal,
  `true`/`false` for bools, enum variant names for enums, the string
  contents for strings. Floats use `%g` in native code (6 significant
  digits) and JavaScript's shortest-round-trip formatting in the
  interpreter, so very precise float printing can differ between the
  interpreter and native builds.
- Strings in compiled programs are `(pointer, byte-length, owned)`
  triples referencing literals (`owned` clear) or runtime-allocated
  buffers (concatenation, indexing, slicing, and SHA-256 results
  are `owned`). Ownership is move-based as before; `+`/`+=` borrow
  their operands and allocate a fresh result buffer. Owning values
  (strings and containers of them) are destroyed deterministically
  exactly once — at scope exit, on overwrite, on transfer, or via
  `drop(x)` (KRY4015) — in all engines; see the OWNERSHIP doc for
  the branch-merge rule and the remaining limits (channels and
  spawn packs are not freed yet).

## 11. Built-in functions

`len`, `chars`, `slice`, `sha256`, `abs`, `min`, `max`, `drop`, the
casts `i64`/`f64`, the concurrency built-ins `send`, `recv`,
`join`, `dup` (plus the `spawn` expression and `chan<T>()` creation
syntax), and the `Option`/`Result` built-ins `some`, `none`, `ok`,
`err`, `isSome`, `isNone`, `isOk`, `isErr`, `unwrapOr` (§4.1). `drop(x)` destroys an owning value in place and consumes
the variable/place (KRY4015 when the argument owns nothing).
User code cannot redefine built-ins (KRY3017). Array and string
*methods* (§6.4) are built in the same sense and cannot be shadowed
by an `impl` named `len`/`sort`/… on an array type (there is no such
syntax — `impl` targets named types only). See
STANDARD-LIBRARY.md. `sha256` and all concurrency built-ins require
the standard runtime profile (KRY3101 under `--runtime minimal`).

## 12. Planned (not in v0.5.1)

Closures, dynamic collections (vectors/maps/sets beyond
fixed-size arrays), reference-typed struct fields, string/other
channel element types, iterators, trait-like interfaces (methods
via `impl` landed in Stage 6b; traits remain), FFI
`unsafe` blocks, WebAssembly and smart-contract targets.
Ordering and details: ROADMAP.md.
