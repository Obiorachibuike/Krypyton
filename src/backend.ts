import { Program } from "./ast";
import { emitC } from "./cbackend";
import { emitLLVM } from "./llvm";
import { KryptonError } from "./token";

export type BackendName = "llvm" | "c" | "cranelift";
export interface BuildOptions { runtime: "minimal" | "standard"; optimization: "debug" | "release"; target?: string; }
export interface BackendArtifact { backend: BackendName; format: "llvm-ir" | "c-source" | "object"; contents: string | Uint8Array; }
export interface NativeBackend { readonly name: BackendName; emit(program: Program, options: BuildOptions): BackendArtifact; }

export class LLVMBackend implements NativeBackend {
  readonly name = "llvm" as const;
  emit(program: Program, _options: BuildOptions): BackendArtifact {
    return { backend: this.name, format: "llvm-ir", contents: emitLLVM(program) };
  }
}

export class CBackend implements NativeBackend {
  readonly name = "c" as const;
  emit(program: Program, _options: BuildOptions): BackendArtifact {
    return { backend: this.name, format: "c-source", contents: emitC(program) };
  }
}

/**
 * Cranelift is not implemented yet: the Rust helper under
 * backends/cranelift-helper is a scaffold that exits with an error, and
 * this adapter says so explicitly instead of pretending to emit code.
 * See BACKENDS.md for the planned protocol and remaining work.
 */
export class CraneliftBackend implements NativeBackend {
  readonly name = "cranelift" as const;
  emit(_program: Program, _options: BuildOptions): BackendArtifact {
    throw new KryptonError("Cranelift backend is not available yet. Build with --backend llvm (requires Clang) or --backend c (requires a C compiler); see BACKENDS.md", 1, 1, "KRY9001");
  }
}

export function createBackend(name: BackendName): NativeBackend {
  if (name === "llvm") return new LLVMBackend();
  if (name === "c") return new CBackend();
  return new CraneliftBackend();
}
