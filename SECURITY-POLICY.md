# Security policy

Krypton is pre-1.0 software under active development. Only the
latest `main` branch state should be treated as the supported
version; there are no maintained release lines yet.

## Reporting a vulnerability

Please report suspected security issues in the compiler, runtime, or
toolchain privately to the project maintainer through GitHub
(private vulnerability reporting / security advisories on
`Obiorachibuike/Krypyton` if enabled there, otherwise by opening an
issue titled "security report" **without** proof-of-concept secrets
or exploit details, and asking for a private contact channel).

Include: Krypton version/commit, the input file or command line that
triggers the issue, observed behaviour, and impact as you understand
it. Do not include credentials, tokens, or private data in reports.
Please allow reasonable time for a fix before public disclosure.

## Scope notes

- The compiler must never execute untrusted source as shell commands,
  crash with raw stack traces on malformed input, or leak secrets or
  environment data in diagnostics. Parser/lexer robustness issues
  (non-`KryptonError` crashes, unbounded recursion on nested input)
  are security bugs — see `tests/fuzz.test.cjs`.
- Generated native code intentionally reflects the documented
  semantics in LANGUAGE-SPEC.md §7 (wrapping i64 arithmetic, native
  division-by-zero behaviour). Reports that a checked Krypton
  program can violate the ownership/type rules are in scope;
  programs that rely on documented undefined corners are not.
- Practices to avoid in reports and fixes: printing environment
  variables or stack traces in user-facing errors, invoking shells
  with interpolated file names, and adding cryptographic algorithms
  that are not standardized with published test vectors.
