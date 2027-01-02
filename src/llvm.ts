import { Program } from "./ast";
import { checkProgram, isMutableRefType } from "./semantic";
import { lowerCheckedKir } from "./kir";
import { emitLLVMFromKir } from "./kirLLVM";

/**
 * LLVM IR backend entry point. Since Stage 5 the IR is generated
 * from the verified KIR module (src/kirLLVM.ts); this module keeps
 * the check + KRY0002 gate. See BACKENDS.md.
 */
export function emitLLVM(
  program: Program,
  profile: "minimal" | "standard" = "standard",
  optimization: "debug" | "release" = "debug",
): string {
  checkProgram(program, { runtimeProfile: profile });
  // KIR gate: invalid IR never reaches codegen (KRY0002). `release`
  // additionally runs the KIR optimiser (and re-verifies) before IR
  // generation; Clang -O2 finishes the job at build time.
  return emitLLVMFromKir(lowerCheckedKir(program, optimization), profile);
}

// Re-exported for callers that used the old type map name.
export { isMutableRefType };
