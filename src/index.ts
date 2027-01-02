import { Program } from "./ast";
import { tokenize } from "./lexer";
import { Parser } from "./parser";
import { checkProgram } from "./semantic";

export const VERSION = "0.5.1";

export { tokenize } from "./lexer";
export { Parser } from "./parser";
export { checkProgram, checkProgramDetailed, BUILTIN_NAMES } from "./semantic";
export type { CheckResult, CheckOptions } from "./semantic";
export { loadProgramFromFile, readSourceText } from "./loader";
export { emitCraneliftPlan } from "./craneliftPlan";
export { interpret, interpretWithStats, runTests } from "./interpreter";
export type { InterpretStats } from "./interpreter";
export { emitLLVM } from "./llvm";
export { emitC } from "./cbackend";
export { emitCFromKir } from "./kirC";
export { emitLLVMFromKir } from "./kirLLVM";
export { lowerToKir, verifyKir, optimizeKir, printKir, KIR_VERSION } from "./kir";
export type { KirModule, KirFunction, KirBlock, KirInstr, KirVerifyResult } from "./kir";
export { formatProgram } from "./formatter";
export { KryptonError, ChibuError } from "./token";
export type { KryptonError as KryptonErrorType } from "./token";
export { createBackend, LLVMBackend, CBackend, CraneliftBackend } from "./backend";
export type { BackendArtifact, BackendName, BuildOptions, NativeBackend, RuntimeProfile } from "./backend";
export type {
  AssignmentOperator, BinaryOperator, EnumDecl, Expr, FunctionDecl, ImportDecl,
  MatchArm, Parameter, Program, ResolvedType, Statement, StructDecl, StructField,
  TypeName, TypeRef, UnaryOperator,
} from "./ast";

/** Parse and statically check a source string. */
export function compile(source: string): { program: Program } {
  const program = new Parser(tokenize(source)).parse();
  checkProgram(program);
  return { program };
}

/** Parse without checking (used by the formatter). */
export function parse(source: string): Program {
  return new Parser(tokenize(source)).parse();
}
