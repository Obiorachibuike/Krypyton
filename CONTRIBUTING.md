# Contributing

## Setup

```bash
npm install
npm test   # builds with tsc, then runs node --test tests/*.test.cjs
```

Node 20+ is required. A C compiler (`cc`) enables the native C
backend tests; Clang 17+ enables the LLVM native-conformance tests
(otherwise that one test is reported as skipped — never silently
"passed").

## Ground rules (from the project engineering policy)

1. **Inspect before implementing; preserve working code.** The v0.1
   sources live extracted in the repo (the former snapshot zip was
   deleted after extraction and is recoverable from git history);
   evolve the extracted sources, keep
   `.cbs` files and legacy exported names working unless a change is
   deliberate and documented as breaking.
2. **No fake implementations.** Do not add syntax the compiler
   cannot parse, check, and execute/compile on every advertised
   backend, and do not claim a feature in docs before its tests
   pass. If a backend cannot support something yet, it must fail
   with a coded diagnostic (e.g. KRY9001), not emit wrong code.
3. **Every feature ships with tests**: positive and negative cases
   (valid programs run; invalid programs fail with the intended
   error code). Ownership/type changes need both. Backend changes
   need conformance-corpus entries so interpreter/C/LLVM agree.
4. **Diagnostics**: use `KryptonError` with a stable code from
   ERROR-CODES.md (add new codes there in the same change), a real
   source location, and no stack traces or environment data in
   user-facing messages.
5. **Security**: spawn tools with argument arrays, never a shell
   with interpolated strings; treat all source input as untrusted
   (the fuzz smoke tests must keep passing); use only standardized
   cryptography with published test vectors.
6. **Docs follow behaviour**: update LANGUAGE-SPEC.md,
   IMPLEMENTATION-STATUS.md, CLI-REFERENCE.md / ERROR-CODES.md, and
   CHANGELOG.md in the same change as any behaviour change.
7. Run `npm test` (and `node bench/benchmark.cjs` if you touched
   performance-sensitive paths) and report actual results — counts
   and skips included — in the pull request.
