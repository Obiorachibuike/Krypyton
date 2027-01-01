import { Program } from "./ast";
import { checkProgram, isMutableRefType } from "./semantic";
import { assertKirVerified, lowerToKir } from "./kir";
import { emitLLVMFromKir } from "./kirLLVM";

/**
 * LLVM IR backend entry point. Since Stage 5 the IR is generated
 * from the verified KIR module (src/kirLLVM.ts); this module keeps
 * the check + KRY0002 gate. See BACKENDS.md.
 */
export function emitLLVM(program: Program, profile: "minimal" | "standard" = "standard"): string {
  checkProgram(program, { runtimeProfile: profile });
  assertKirVerified(program); // KIR gate: invalid IR never reaches codegen (KRY0002)
  return emitLLVMFromKir(lowerToKir(program), profile);
}

// Re-exported for callers that used the old type map name.
export { isMutableRefType };
