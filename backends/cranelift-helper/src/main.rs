//! Planned native Cranelift helper for Krypton.
//!
//! Status (v0.2): SCAFFOLD ONLY. This binary intentionally exits with an
//! error instead of emitting code, so the TypeScript front end can never
//! accidentally claim a Cranelift build succeeded. The planned protocol
//! is a JSON description of the typed program on stdin and an object
//! file on stdout, generated with cranelift-object; neither the parser
//! for that protocol nor any code generation is implemented yet.
//! See BACKENDS.md for the remaining work and acceptance criteria.
fn main() {
    eprintln!("Krypton Cranelift backend is not implemented yet (v0.2). Build with --backend llvm or --backend c.");
    std::process::exit(2);
}
