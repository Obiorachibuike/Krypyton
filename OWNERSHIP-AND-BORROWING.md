# Ownership and borrowing (v0.4)

This document describes exactly what the v0.4 checker enforces. The
borrowing engine is the reason compile-time rejection of unsafe
memory operations is possible at all: the checker proves the rules
below over the checked AST (with non-lexical borrow regions) before
any backend runs the program. It does not claim Rust-equivalent
guarantees — see the limitations at the end.

## Ownership (moves)

- **Copy types**: `i64`, `f64`, `bool`, enums, shared references
  (`&T`), structs whose fields are all (recursively) Copy, and
  arrays `[T; N]` whose element type is Copy. Using
  a Copy value copies it; the source remains usable.
- **Move-only types**: `string`, `&mut T`, `chan<T>`, `task`,
  structs with any move-only field, and arrays with a move-only
  element type. The following *move* the value
  and invalidate the source variable — storing it in a new variable
  (`let t = s;`), passing it by value to a function, returning it,
  assigning it (`x = s;`), or storing it in a struct literal. Any
  later use of a moved variable is **KRY4001** ("use of moved
  value") with the location of the use.
- **Arrays**: whole arrays move/copy as values like structs.
  Elements are places: `arr[i] = v`, `arr[i].field`, and
  `&mut arr[i]` behave like the corresponding field accesses for
  borrowing and assignment. Copy elements copy out
  (`let x = arr[i];` keeps `arr` usable); moving a non-Copy element
  out of an array is rejected (**KRY4011**, same rule as fields) —
  move the whole array or borrow the element instead. Array
  elements in literals move into the literal like struct fields.
- **Reinitialisation**: assigning to a moved variable (`s = "b";`)
  makes it usable again (whole-variable assignment).
- **const**: `const` variables reject all assignment forms
  (**KRY3009**), whether or not they were moved, and reject `&mut`
  borrows (**KRY4009**). `let` variables are mutable.
- **Built-ins borrow**: `len(s)` and `sha256(s)` do not move `s`.
  `send`/`recv`/`dup` borrow their channel argument; only `join`
  consumes (its `task` argument).
- **Control-flow merging (conservative)**:
  - `if`: after the statement, a variable is moved if it was moved
    on *either* branch (or was already moved).
  - `while`: the body is checked, then checked again starting from
    the post-first-iteration state, so moving the same string every
    iteration is rejected; after the loop, a variable moved in the
    body counts as moved (the loop may have run).
  - `match`: arm bodies are checked from the pre-match state and
    merged like `if` branches.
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

## Borrowing

- **Method receivers** (Stage 6b): `fn m(self)` moves the receiver
  (later uses are KRY4001), `fn m(&self)` auto-borrows shared,
  `fn m(&mut self)` auto-borrows mutably — calling an `&mut self`
  method through a shared reference is KRY4007, and through a
  `&mut` variable it reborrows (`&*r`), so chains like
  `c.inc().inc()` type-check. Built-in array `&mut` methods
  (`sort`/`fill`/`swap`/`rotate`) follow the same place rules and
  work on nested places (`grid[1].fill(9)`, `self.scores.fill(10)`).
- `&place` creates a **shared** borrow; `&mut place` a **mutable**
  (exclusive) borrow. A *place* is a variable, a field chain
  (`p.x`), or a dereference (`*r`). Borrowing anything else is
  KRY4013.
- **Liveness is non-lexical (NLL)**: a borrow is live from its
  creation until its *last use*, not until the end of its scope.
  Code after the last use may mutate the owner freely.
- While a borrow is live:
  - no second **mutable** borrow, and no mutable borrow at all
    while a shared borrow is live — **KRY4003**;
  - no **shared** borrow while a mutable borrow is live —
    **KRY4002** (multiple simultaneous shared borrows are fine);
  - the owner may not be **moved** (**KRY4004**), **assigned to**
    (**KRY4005**), or **read** while mutably borrowed (**KRY4006**).
- **Writing through references**: `*r = v` and `r.field = v` require
  `r: &mut T`. Through a shared reference they are **KRY4007**, as
  is creating `&mut` through a shared reference. Writing a numeric
  place through `&mut` with compound assignment works as usual.
- **Rebinding vs writing through**: assigning to a reference
  *variable* itself (`r = &other;`) writes the variable's slot, not
  through the reference, and is allowed (subject to the usual
  const/borrowed checks on the variable). The previously held
  borrow ends.
- **Mutable references are move-only**: passing an `&mut` to a
  function moves it; using it afterwards is **KRY4008**. Shared
  references are Copy.
- **Reborrowing**: `&*r` reborrows the pointee of `r`. Borrowing a
  reference variable itself (`&r` where `r: &T`) is rejected
  (KRY4013) — there are no `&&T` types in v0.3.
- **Returning references**: a function may return a reference only
  if it cannot dangle — returning a reference *parameter* (or a
  call that returns one) is allowed; returning a reference to a
  local value is **KRY4010** (dangling reference).
- **Field moves**: copying a Copy field out of a struct is fine,
  but moving a non-Copy field out (`let s: string = w.inner;`) is
  **KRY4011** — move the whole struct, or copy the field first.
  Moving out of a dereference is also KRY4011.
- **Struct fields cannot have reference types in v0.3** (KRY4012);
  that is a deliberate deferral, not an oversight.

Valid (NLL: the shared borrow is dead after the `say`):

```krypton
fn bump(p: &mut i64) -> void { *p += 1; }
let x: i64 = 1;
let r: &i64 = &x;
say *r;
bump(&mut x);
say x;
```

Invalid (KRY4003: `s` is still used after the `&mut` is created):

```krypton
let x: i64 = 1;
let s: &i64 = &x;
let m: &mut i64 = &mut x;
say *s + *m;
```

## Concurrency interaction

- `spawn f(args)` **transfers** its arguments: they are evaluated in
  the spawner and owned by the task. Moving a channel into a task
  makes the spawner's handle unusable afterwards (KRY4001) — use
  `dup` first if both sides need an end.
- **References may not cross threads**: passing any `&T`/`&mut T`
  argument to `spawn` is **KRY4014**. There are no globals, so the
  only shared objects between tasks are channels (internally
  synchronized queues) — unsynchronized shared mutable access has
  no syntax in safe v0.4 code.
- `join(t)` consumes the task handle (a second `join` is KRY4001).
- In the interpreter the tasks are cooperatively scheduled and a
  deadlocked program is reported (KRY5005) rather than hanging;
  in native builds tasks are OS threads and a deadlocked program
  blocks. Scheduling order is unspecified either way.

## Not yet implemented (explicit limits of v0.5.1)

- **String ownership (v0.5.1)**: strings are move-only owned values.
  `a + b` and `a += b` *borrow* both operands and produce a fresh
  owned buffer; `s[i]`/`slice(...)` likewise borrow `s` and return
  a new owned string. Moving a string out of a struct/array element
  follows the usual non-Copy rules (KRY4011). String elements are
  immutable places: `s[i] = ...` and borrowing a single element are
  rejected (KRY4013) — build a new string instead.
- **Deterministic destruction** (Stage 3): owning values — strings,
  and structs/arrays transitively containing them — are destroyed
  exactly once at well-defined points: scope exit (reverse
  declaration order, on every path including early returns), when
  overwritten by assignment, when transferred to a callee, caller,
  container, or channel, and by the explicit `drop(x)` built-in
  (KRY4015 for Copy values, references, and `void`, which own
  nothing). Native strings carry an `owned` flag (literals are
  `owned=0` static storage; concatenation, `s[i]`, `slice`, and
  `sha256` results are `owned=1` heap buffers; `s[i]`/`slice` copy
  rather than view, so dropping the source cannot dangle the
  result). Destruction is idempotent in native code (dropped
  strings are zeroed), and the KIR verifier proves exactly-once
  statically. One limit remains in this area: channels/spawn
  argument packs are still never freed. (Values consumed on only
  some falling-through paths are destroyed exactly once on every
  path: each owned slot carries a Stage 6a runtime drop flag that
  guards its drops.) Transient subexpression temporaries
  nested inside larger expressions are not yet destroyed natively
  (statement-level temporaries — `say` values, discarded call
  results — are). `interpretWithStats()` counts destructions in
  the interpreter; see `tests/destruction.test.cjs`.
- **Reference fields** in structs (KRY4012), double references
  (`&&T`), and closures capturing borrows.
- **Lifetimes beyond borrow regions**: v0.3 has no explicit
  lifetime parameters; the KRY4010 rule (return only parameter /
  call references) is the escape check.
- **Generics** (Stage 4) are monomorphized by the checker: each
  concrete instantiation is an ordinary monomorphic declaration,
  so all rules above apply unchanged to clones. Generic
  `Option<T>`/`Result<T, E>` values follow the same rules:
  `isSome`/`isNone`/`isOk`/`isErr` borrow the container,
  `unwrapOr` consumes container and fallback (the payload moves
  out; the remainder is destroyed per the rules above), and
  `some`/`none`/`ok`/`err` transfer their payload into the
  synthesized struct. Traits remain unimplemented.

## Safety story as of v0.4 (precise version)

What the language *cannot express* is as important as what the
checker proves: there are no raw pointers, no unchecked indexing
(array access is bounds-checked at run time — KRY5006 in the
interpreter, an abort natively), no manual
allocation/free, no `unsafe`, and no way to manufacture a reference
except by borrowing a place the checker can see. Consequently
buffer overflows, use-after-free, double-free, and dangling
references have no syntax to be written with in safe code, and the
checker additionally rejects use-after-move, conflicting borrows,
write-through-shared, dangling returns, and cross-thread references
at compile time with stable error codes (KRY4xxx).

This is a sound and useful discipline, **not** Rust-level memory
safety: deterministic destruction covers owned string/struct/array
values but channels and spawn packs still leak natively,
control-flow merging is conservative (the checker still forbids
use after a possible move even though destruction is exact),
interpreter/native numeric
divergences remain (see LANGUAGE-SPEC.md §10), and the LLVM backend
does not yet support concurrency (KRY3102). Stronger claims wait
for those milestones, with tests.
