# Ownership and borrowing (v0.2 reality)

This document describes exactly what the v0.2 checker enforces. It
does not claim Rust-equivalent guarantees.

## Implemented: ownership (moves)

- **Copy types** (`i64`, `f64`, `bool`): using a variable copies it;
  the source remains usable.
- **Move-only type** (`string`): the following *move* the value and
  invalidate the source variable — storing it in a new variable
  (`let t = s;`), passing it by value to a user function, returning
  it, and assigning it (`x = s;`). Any later use of a moved variable
  is **KRY4001** ("use of moved value") with the location of the use.
- **Reinitialisation**: assigning to a moved variable (`s = "b";`)
  makes it usable again.
- **const**: `const` variables reject all assignment forms
  (KRY3009), whether or not they were moved.
- **Built-ins borrow**: `len(s)` and `sha256(s)` do not move `s`.
  This is a deliberate, narrow exception modelling read-only access.
- **Control-flow merging (conservative)**:
  - `if`: after the statement, a variable is moved if it was moved
    on *either* branch (or was already moved).
  - `while`: the body is checked, then checked again starting from
    the post-first-iteration state, so moving the same string every
    iteration is rejected; after the loop, a variable moved in the
    body counts as moved (the loop may have run).
  This is a real dataflow analysis over the checked AST — but it is
  deliberately conservative (it may reject some programs a smarter
  analysis would accept, e.g. moving a string in a loop guarded by a
  condition that provably flips). That is documented behaviour, not
  a bug.

Valid:

```krypton
let label: string = "moved";
let copy: string = label;
say copy;
label = "reinitialised";
say label;
```

Invalid (KRY4001 at the `say`):

```krypton
let label: string = "moved";
let copy: string = label;
say label;
```

## Not yet implemented (explicit non-goals of v0.2)

- **Borrowing syntax** (`&x`, `&mut x`), borrow sets, conflict rules
  (many shared *or* one mutable), reborrowing, and lifetimes. The
  parser does not accept `&` expressions yet rather than accepting
  syntax with no semantics.
- **Scoped/lexical regions** beyond the conservative merging above
  (no non-lexical lifetimes).
- **Deterministic destruction**: native backends do not free string
  storage. String values in compiled programs point at literals or
  at runtime allocations (SHA-256 digests) that are never freed.
  Moves are therefore compile-time discipline, not run-time memory
  reclamation. There is no drop order to observe in v0.2 because
  there are no destructors.
- **Thread-safety / data-race analysis**: there is no concurrency in
  the language yet, so there is nothing to race on; claiming a
  Send/Sync-style guarantee today would be meaningless.
- **Escaping analysis** and assignment-through-references checks
  arrive with borrowing.

## Safety story as of v0.2 (precise version)

What the language *cannot express* today is as important as what the
checker proves: there are no raw pointers, no indexing, no manual
allocation/free, no `unsafe`, and no references — so buffer overflows,
use-after-free, double-free, and dangling references have no syntax
to be written with, in safe code. What the checker adds on top is
use-after-move and const-assignment rejection for owned strings.
This is a sound starting point, **not** Rust-level memory safety:
when borrowing and heap types (collections, concatenated strings)
arrive, lifetimes, drop semantics, and unwind-free growth rules
must arrive in the same release, with tests, before stronger claims
are made.
