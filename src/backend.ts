import { Program } from "./ast";
import { emitC } from "./cbackend";
import { emitLLVM } from "./llvm";
import { KryptonError } from "./token";

export type BackendName = "llvm" | "c" | "cranelift";
export type RuntimeProfile = "minimal" | "standard";
export interface BuildOptions { runtime: RuntimeProfile; optimization: "debug" | "release"; target?: string; }
export interface BackendArtifact { backend: BackendName; format: "llvm-ir" | "c-source" | "cranelift-plan" | "object"; contents: string | Uint8Array; }
export interface NativeBackend { readonly name: BackendName; emit(program: Program, options: BuildOptions): BackendArtifact; }

export class LLVMBackend implements NativeBackend {
  readonly name = "llvm" as const;
  emit(program: Program, options: BuildOptions): BackendArtifact {
    return { backend: this.name, format: "llvm-ir", contents: emitLLVM(program, options.runtime, options.optimization) };
  }
}

export class CBackend implements NativeBackend {
  readonly name = "c" as const;
  emit(program: Program, options: BuildOptions): BackendArtifact {
    return { backend: this.name, format: "c-source", contents: emitC(program, options.runtime, options.optimization) };
  }
}

/**
 * Cranelift code generation is not available yet: the Rust helper is
 * a scaffold and cannot even be built in environments without a Rust
 * toolchain / crates.io access. The TypeScript side of the protocol
 * exists (`emitCraneliftPlan`, `krypton emit-cranelift`), but this
 * adapter must not pretend to produce machine code. See BACKENDS.md.
 */
export class CraneliftBackend implements NativeBackend {
  readonly name = "cranelift" as const;
  emit(_program: Program, _options: BuildOptions): BackendArtifact {
    throw new KryptonError("Cranelift backend code generation is not available yet (no verified Rust helper). Build with --backend llvm (requires Clang) or --backend c (requires a C compiler); use 'krypton emit-cranelift' to inspect the protocol plan document", 1, 1, "KRY9001");
  }
}

export function createBackend(name: BackendName): NativeBackend {
  if (name === "llvm") return new LLVMBackend();
  if (name === "c") return new CBackend();
  return new CraneliftBackend();
}
