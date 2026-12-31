import { Program } from "./ast";
import { tokenize } from "./lexer";
import { Parser } from "./parser";
import { checkProgram } from "./semantic";

export const VERSION = "0.2.0";

export { tokenize } from "./lexer";
export { Parser } from "./parser";
export { checkProgram, checkProgramDetailed, BUILTIN_NAMES } from "./semantic";
export type { CheckResult } from "./semantic";
export { interpret, runTests } from "./interpreter";
export { emitLLVM } from "./llvm";
export { emitC } from "./cbackend";
export { formatProgram } from "./formatter";
export { KryptonError, ChibuError } from "./token";
export type { KryptonError as KryptonErrorType } from "./token";
export { createBackend, LLVMBackend, CBackend, CraneliftBackend } from "./backend";
export type { BackendArtifact, BackendName, BuildOptions, NativeBackend } from "./backend";
export type {
  AssignmentOperator, BinaryOperator, Expr, FunctionDecl, Parameter,
  Program, ResolvedType, Statement, TypeName, TypeRef, UnaryOperator,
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
