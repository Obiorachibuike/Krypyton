//! Krypton Cranelift helper — protocol ingestion only (v0.3).
//!
//! Reads a `krypton-cranelift-plan-v1` JSON document from stdin (as
//! produced by `krypton emit-cranelift`), checks the protocol marker,
//! and then exits with an error: Cranelift code generation is NOT
//! implemented in this build. This binary intentionally links no
//! Cranelift crates yet, so the prestigious-sounding helper can
//! never silently produce a wrong "successful" object file.
//!
//! Remaining work before this may emit machine code (see BACKENDS.md):
//!   1. Build in an environment with a Rust toolchain and crates.io
//!      access; pin cranelift-* versions in Cargo.toml accordingly.
//!   2. Parse the plan JSON with serde into typed structures.
//!   3. Lower each function/struct/enum with cranelift-frontend and
//!      emit an object file with cranelift-object.
//!   4. Add the shared conformance corpus (tests/backends.test.cjs
//!      equivalent) exercising this helper end-to-end.
//!   5. Only then drop the exit(2) below and the KRY9001 guard in the
//!      TypeScript backend.
use std::io::Read;

fn main() {
    let mut input = String::new();
    if std::io::stdin().read_to_string(&mut input).is_err() {
        eprintln!("krypton-cranelift: failed to read plan document from stdin");
        std::process::exit(2);
    }
    if !input.contains("\"krypton-cranelift-plan-v1\"") {
        eprintln!("krypton-cranelift: expected a krypton-cranelift-plan-v1 JSON document on stdin");
        std::process::exit(2);
    }
    eprintln!(
        "krypton-cranelift: received a valid protocol-v1 plan ({} bytes), but \
         Cranelift code generation is not implemented in this build yet. \
         Build with --backend llvm or --backend c.",
        input.len()
    );
    std::process::exit(2);
}
