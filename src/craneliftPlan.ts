import { Program } from "./ast";
import { checkProgram } from "./semantic";

/**
 * Cranelift plan document (protocol v1) — the JSON the future Rust
 * Cranelift helper will consume on stdin.
 *
 * Status: the TypeScript side of the protocol is implemented and
 * tested (`krypton emit-cranelift`), but the Rust helper cannot be
 * built in the current environment (no `rustc`, and crates.io is not
 * reachable from the sandbox), so no Cranelift code generation is
 * claimed yet. `krypton build --backend cranelift` still fails with
 * KRY9001. See BACKENDS.md for the remaining steps.
 */
export function emitCraneliftPlan(program: Program): string {
  checkProgram(program);
  const plan = {
    format: "krypton-cranelift-plan-v1",
    version: 1,
    functions: program.functions.map((fn) => ({
      name: fn.name,
      params: fn.params.map((p) => ({ name: p.name, type: p.type.name })),
      returnType: fn.returnType.name,
      bodyStatements: fn.body.length,
    })),
    structs: program.structs.map((s) => ({
      name: s.name,
      fields: s.fields.map((f) => ({ name: f.name, type: f.type.name })),
    })),
    enums: program.enums.map((e) => ({
      name: e.name,
      variants: e.variants.map((v) => v.name),
    })),
    topLevelStatements: program.statements.length,
  };
  return JSON.stringify(plan, null, 2) + "\n";
}
