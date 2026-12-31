# ChibuScript Language Specification — v0.1 (Draft)

**Status:** Frozen architectural baseline; language surface and implementation are an evolving v0.1 draft.  
**Implementation language:** TypeScript.  
**Primary purpose:** General-purpose, performance-oriented systems and application programming.

## 1. Design goals

ChibuScript targets native performance, predictable resource use, strict compile-time memory safety, small deployable artifacts, and approachable syntax. Performance parity with Rust is a goal to measure, not a claim. The language must not require Node.js or a garbage-collected VM to execute compiled applications.

## 2. Architecture decisions

- Strict ownership and borrowing; no implicit shared mutable aliases.
- Two runtime profiles: `minimal` and `standard`.
- Two native compilation backends behind one compiler interface: LLVM and Cranelift.
- Ahead-of-time compilation is the production path.
- TypeScript implements the initial compiler front end and orchestration.
- LLVM IR is emitted by the TypeScript compiler. A native Rust helper will provide Cranelift code generation.
- The interpreter is a development and testing tool, not the required production runtime.

## 3. Source files and lexical rules

- Source extension: `.cbs`.
- Source text is UTF-8.
- Identifiers begin with an ASCII letter or underscore and continue with letters, digits, or underscores.
- Keywords: `let`, `const`, `say`, `true`, `false`.
- `#` and `//` begin line comments.
- Strings use double quotes. Supported escapes in v0.1: `\\n`, `\\t`, `\\"`, `\\\\`.
- Semicolons are optional statement terminators.
- Newlines separate statements in the initial grammar.

## 4. Initial grammar

```ebnf
program       = { statement } EOF ;
statement     = declaration | sayStatement ;
declaration   = ("let" | "const") identifier [ ":" type ] "=" expression [ ";" ] ;
sayStatement  = "say" expression [ ";" ] ;
type          = "number" | "string" | "bool" ;
expression    = additive ;
additive      = multiplicative { ("+" | "-") multiplicative } ;
multiplicative= primary { ("*" | "/") primary } ;
primary       = number | string | "true" | "false" | identifier | "(" expression ")" ;
```

## 5. Types and semantics

The initial type set is `number`, `string`, and `bool`. `number` currently maps to signed 64-bit integers for integer literals and IEEE-754 double for fractional literals in LLVM emission. Arithmetic operators are numeric-only. Declarations are statically checked. `let` is mutable in the full language design; `const` is immutable. The current interpreter's first vertical slice stores values but assignment statements are not yet in the grammar. The implementation does not yet enforce reassignment restrictions because assignment syntax is not present.

## 6. Ownership and borrowing

The architectural contract is strict ownership and borrowing. The full design will include move semantics, shared immutable borrows, exclusive mutable borrows, lifetime validation, deterministic destruction, and explicit unsafe blocks for operations outside the safe model. **The initial executable slice does not yet implement references, moves, lifetimes, or a borrow checker.** These are mandatory before ChibuScript can claim strict memory safety.

## 7. Runtime profiles

- `minimal`: only compiler-required runtime support and explicitly used facilities; no mandatory VM or garbage collector.
- `standard`: optional standard library services for I/O, files, networking, collections, concurrency, and other application needs.

Runtime profile selection must not silently change language semantics.

## 8. Compiler and backends

The front end consists of lexer, parser, AST, semantic analysis, and later ownership analysis. Backend interface:

```ts
interface NativeBackend {
  readonly name: "llvm" | "cranelift";
  emit(program: TypedProgram, options: BuildOptions): Promise<Artifact>;
}
```

LLVM backend: emit textual LLVM IR, then invoke a compatible LLVM toolchain (currently `clang`) to produce native executables. Cranelift backend: use a Rust helper linked against Cranelift crates; it is not implemented in this first slice.

## 9. Initial CLI contract

- `cbs check file.cbs`
- `cbs run file.cbs` (development interpreter)
- `cbs emit-llvm file.cbs [-o output.ll]`
- `cbs build file.cbs [-o executable]` (LLVM/Clang backend)

## 10. Error reporting

Diagnostics use stable codes, source line and column, concise explanations, and actionable messages. Compiler failures must not expose raw stack traces by default.

## 11. Compatibility and non-goals for v0.1

The first vertical slice supports declarations, literals, arithmetic, and `say`. Functions, modules, classes, control flow, generics, async, native threads, full ownership checking, package management, and the Cranelift adapter are planned features, not yet implemented.

## 12. Performance validation

Claims are accepted only after reproducible benchmarks. Compare release builds against Rust using equivalent algorithms, compiler flags, target CPU, input sizes, and runtime conditions. Track throughput, latency, peak resident memory, executable size, and cold-start time.
