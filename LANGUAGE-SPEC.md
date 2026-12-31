# Krypton Language Specification — v0.2

Status: describes the implemented v0.2.0 compiler. Anything marked
"planned" is not accepted by the compiler. The historical v0.1 draft
is preserved at `docs/LANGUAGE-SPEC-v0.1.md`.

## 1. Overview

Krypton is a statically typed, compiled language. Programs are
top-level statements plus top-level function declarations. There are
no classes, modules, generics, closures, concurrency constructs, or
reference types in v0.2; the parser does not accept syntax the
compiler cannot execute.

## 2. Lexical rules

- Source files are UTF-8; extensions `.kr` (canonical), `.krypt`
  (accepted), and `.cbs` (legacy) are all read.
- Identifiers: ASCII letter or `_`, followed by letters/digits/`_`.
- Comments: `#...` or `//...` to end of line.
- Numbers: decimal integers and floats, with optional exponent
  (`1.5`, `1e3`, `2.5e-2`). Integer literals are arbitrary precision
  in the lexer, but native `i64` execution wraps modulo 2^64; the
  interpreter's `bigint` values do not wrap (see §7).
- Strings: double-quoted; escapes `\n \t \r \0 \" \\`.
- Keywords: `let const say true false fn if else while return mut`.
  (`mut` is reserved for the future borrowing syntax and is not
  currently usable.)
- Semicolons are optional statement terminators.

## 3. Grammar (EBNF)

```ebnf
program       = { functionDecl | statement } EOF ;
functionDecl  = "fn" identifier "(" [ param { "," param } ] ")"
                [ "->" type ] block ;
param         = identifier ":" type ;
statement     = declaration | sayStmt | assignment | callStmt
              | ifStmt | whileStmt | returnStmt | block ;
declaration   = ("let" | "const") identifier [ ":" type ] "=" expr [";"] ;
sayStmt       = "say" expr [";"] ;
assignment    = identifier ("="|"+="|"-="|"*="|"/="|"%=") expr [";"] ;
callStmt      = call [";"] ;
ifStmt        = "if" expr block [ "else" block ] ;
whileStmt     = "while" expr block ;
returnStmt    = "return" [ expr ] [";"] ;
block         = "{" { statement } "}" ;
type          = "i64" | "f64" | "number" | "string" | "bool" | "void" ;
expr          = logicalOr ;
logicalOr     = logicalAnd { "||" logicalAnd } ;
logicalAnd    = equality { "&&" equality } ;
equality      = comparison { ("==" | "!=") comparison } ;
comparison    = additive { ("<"|"<="|">"|">=") additive } ;
additive      = multiplicative { ("+"|"-") multiplicative } ;
multiplicative= unary { ("*"|"/"|"%") unary } ;
unary         = ("-" | "!") unary | postfix ;
postfix       = primary [ "(" [ expr { "," expr } ] ")" ] ;
primary       = number | string | "true" | "false" | identifier
              | "(" expr ")" ;
```

Only named functions (user `fn`s or built-ins) can be called.
Functions exist only at the top level; nested function declarations
are a syntax error. The name `main` is reserved for the synthesized
program entry point and cannot be declared as a function.

## 4. Types

Concrete types are `i64`, `f64`, `string`, `bool`, and `void`.
`number` is a legacy annotation accepted only on `let`/`const`
declarations, where it accepts an `i64` or `f64` initializer and the
variable then has that concrete type. Using `number` as a parameter
or return type is an error (KRY3004) asking for `i64` or `f64`.
See [TYPE-SYSTEM.md](TYPE-SYSTEM.md) for inference and conversion rules.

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

## 6. Ownership (summary)

`i64`/`f64`/`bool` are Copy. `string` is move-only: assigning,
passing by value, or returning a string variable transfers ownership
and later uses are rejected (KRY4001) until the variable is
reassigned. Branch and loop merges are conservative. Full details
and explicit limitations: [OWNERSHIP-AND-BORROWING.md](OWNERSHIP-AND-BORROWING.md).

## 7. Semantics notes

- Integer arithmetic is two's-complement wrapping in native code
  (LLVM plain `add`/`sub`/`mul`; the C backend is built with
  `-fwrapv`). The interpreter uses `bigint` and does not wrap, so
  programs that overflow `i64` can diverge between the interpreter
  and native code. Avoid relying on overflow.
- Integer division truncates toward zero; `%` is the matching
  remainder (sign of the dividend). Division by a literal zero is a
  compile-time error (KRY3005). Division by a variable zero throws
  KRY5001 in the interpreter; in native code it is undefined behaviour
  (typically a trap) — guard divisors in native builds.
- Mixed `i64`/`f64` arithmetic promotes to `f64`. There is no other
  implicit conversion; use the casts `i64(x)` (truncates toward zero)
  and `f64(x)`.
- `&&`/`||` short-circuit in all backends. Equality on strings
  compares contents. `+` on strings is not supported in v0.2
  (KRY3002) because owned-string concatenation semantics are not yet
  implemented.
- `say` prints a newline-terminated line: integers in decimal,
  `true`/`false` for bools, the string contents for strings. Floats
  use `%g` in native code (6 significant digits) and JavaScript's
  shortest-round-trip formatting in the interpreter, so very precise
  float printing can differ between the interpreter and native builds.
- Strings in compiled programs reference literals or runtime-allocated
  buffers (SHA-256 results). v0.2 has no deterministic drop/free:
  moved-from variables simply become unusable at compile time, and
  runtime allocations are not freed (see OWNERSHIP doc).

## 8. Built-in functions

`len`, `sha256`, `abs`, `min`, `max`, and the casts `i64`, `f64`.
User code cannot redefine them (KRY3017). See STANDARD-LIBRARY.md.

## 9. Planned (not in v0.2)

Borrowing (`&`/`&mut`, lifetimes), modules/imports, generics,
structs/enums, closures, arrays/collections, string concatenation,
error types (`Result`), iterators, async/concurrency, FFI `unsafe`
blocks, WebAssembly and smart-contract targets. Ordering and details:
ROADMAP.md.
