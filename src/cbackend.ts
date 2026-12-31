import { Expr, FunctionDecl, Program, ResolvedType, Statement } from "./ast";
import { checkProgram } from "./semantic";

/**
 * C11 backend for Krypton v0.2.
 *
 * Emitting C (then compiling with the platform C compiler) gives a
 * second, independent native backend that works with the ubiquitous
 * `cc` toolchain instead of requiring Clang/LLVM. Both backends are
 * checked by the same front end and covered by the same conformance
 * tests in tests/backends.test.cjs. Runtime helpers (SHA-256 and the
 * numeric min/max/abs helpers, whose arguments must be evaluated
 * exactly once) live in runtime/krypton_runtime.c and are linked by
 * `krypton build --backend c`.
 *
 * Signed overflow is defined to wrap: the CLI passes -fwrapv where the
 * compiler accepts it, matching the two's-complement behaviour of the
 * LLVM backend's plain integer instructions.
 */

const C_TYPE: Record<ResolvedType, string> = {
  i64: "long long", f64: "double", string: "const char *", bool: "bool", void: "void",
};

interface Operand { code: string; type: ResolvedType; }
interface Slot { varName: string; type: ResolvedType; }

function cStringLiteral(value: string): string {
  // Octal escapes with exactly three digits are unambiguous in C
  // (unlike \x escapes, which greedily consume following hex digits).
  const bytes = new TextEncoder().encode(value);
  return '"' + Array.from(bytes, (b) => "\\" + b.toString(8).padStart(3, "0")).join("") + '"';
}

class CBuilder {
  lines: string[] = [];
  scopes: Map<string, Slot>[] = [new Map()];
  private varCounter = 0;
  returnType: ResolvedType = "void";

  freshVar(name: string): string {
    return `kr_v_${name}_${this.varCounter++}`;
  }

  emit(line: string): void { this.lines.push(line); }

  pushScope(): void { this.scopes.push(new Map()); }
  popScope(): void { this.scopes.pop(); }
  bind(name: string, slot: Slot): void { this.scopes[this.scopes.length - 1].set(name, slot); }

  lookup(name: string): Slot {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i].get(name);
      if (s) return s;
    }
    throw new Error(`internal error: unbound variable ${name} in C emitter`);
  }

  declare(name: string, type: ResolvedType, initCode: string): void {
    const varName = this.freshVar(name);
    this.emit(`  ${C_TYPE[type]} ${varName} = ${initCode};`);
    this.bind(name, { varName, type });
  }
}

class CModule {
  sigs = new Map<string, { params: { name: string; type: ResolvedType }[]; returnType: ResolvedType }>();

  convert(operand: Operand, target: ResolvedType): Operand {
    if (operand.type === target) return operand;
    if (target === "f64" && operand.type === "i64") return { code: `(double)(${operand.code})`, type: "f64" };
    if (target === "i64" && operand.type === "f64") return { code: `(long long)(${operand.code})`, type: "i64" };
    return operand;
  }

  genExpr(b: CBuilder, expr: Expr): Operand {
    switch (expr.kind) {
      case "number":
        return expr.isFloat
          ? { code: expr.raw, type: "f64" }
          : { code: expr.raw.endsWith("LL") ? expr.raw : `${expr.raw}LL`, type: "i64" };
      case "string": return { code: cStringLiteral(expr.value), type: "string" };
      case "bool": return { code: expr.value ? "true" : "false", type: "bool" };
      case "variable": {
        const slot = b.lookup(expr.name);
        return { code: slot.varName, type: slot.type };
      }
      case "unary": {
        const v = this.genExpr(b, expr.operand);
        return expr.operator === "!"
          ? { code: `(!(${v.code}))`, type: "bool" }
          : { code: `(-(${v.code}))`, type: v.type };
      }
      case "binary": return this.genBinary(b, expr);
      case "call": return this.genCall(b, expr);
    }
  }

  private genBinary(b: CBuilder, expr: Extract<Expr, { kind: "binary" }>): Operand {
    const l = this.genExpr(b, expr.left);
    const r = this.genExpr(b, expr.right);
    const op = expr.operator;
    if (op === "&&" || op === "||") {
      return { code: `((${l.code}) ${op} (${r.code}))`, type: "bool" };
    }
    if (op === "==" || op === "!=") {
      if (l.type === "string") {
        return { code: `(strcmp(${l.code}, ${r.code}) ${op === "==" ? "==" : "!="} 0)`, type: "bool" };
      }
      if (l.type === "bool" && r.type === "bool") {
        return { code: `((${l.code}) ${op} (${r.code}))`, type: "bool" };
      }
      const target: ResolvedType = l.type === "f64" || r.type === "f64" ? "f64" : "i64";
      const a = this.convert(l, target), c = this.convert(r, target);
      return { code: `((${a.code}) ${op} (${c.code}))`, type: "bool" };
    }
    // Arithmetic and ordering comparisons are numeric.
    const target: ResolvedType = l.type === "f64" || r.type === "f64" ? "f64" : "i64";
    const a = this.convert(l, target), c = this.convert(r, target);
    const type: ResolvedType = op === "<" || op === "<=" || op === ">" || op === ">=" ? "bool" : target;
    return { code: `((${a.code}) ${op} (${c.code}))`, type };
  }

  private genCall(b: CBuilder, expr: Extract<Expr, { kind: "call" }>): Operand {
    const name = expr.callee;
    const args = expr.args.map((a) => this.genExpr(b, a));
    switch (name) {
      case "len": return { code: `(long long)strlen(${args[0].code})`, type: "i64" };
      case "sha256": return { code: `kr_sha256_hex(${args[0].code})`, type: "string" };
      case "abs":
        return args[0].type === "f64"
          ? { code: `fabs(${args[0].code})`, type: "f64" }
          : { code: `kr_abs_i64(${args[0].code})`, type: "i64" };
      case "min": case "max": {
        const t = args[0].type;
        const fn = t === "f64" ? `kr_${name}_f64` : `kr_${name}_i64`;
        return { code: `${fn}(${args[0].code}, ${args[1].code})`, type: t };
      }
      case "i64": return this.convert(args[0], "i64");
      case "f64": return this.convert(args[0], "f64");
      default: {
        const sig = this.sigs.get(name);
        if (!sig) throw new Error(`internal error: unknown function ${name} in C emitter`);
        const rendered = args.map((a, i) => this.convert(a, sig.params[i].type).code);
        const code = `kr_fn_${name}(${rendered.join(", ")})`;
        return sig.returnType === "void" ? { code, type: "void" } : { code, type: sig.returnType };
      }
    }
  }

  genBlock(b: CBuilder, stmts: Statement[]): void {
    b.pushScope();
    for (const stmt of stmts) this.genStatement(b, stmt);
    b.popScope();
  }

  private braced(b: CBuilder, stmts: Statement[]): void {
    b.emit("  {");
    this.genBlock(b, stmts);
    b.emit("  }");
  }

  private genStatement(b: CBuilder, stmt: Statement): void {
    switch (stmt.kind) {
      case "declaration": {
        const v = this.genExpr(b, stmt.value);
        b.declare(stmt.name, v.type, v.code);
        return;
      }
      case "say": {
        const v = this.genExpr(b, stmt.value);
        if (v.type === "string") b.emit(`  printf("%s\\n", ${v.code});`);
        else if (v.type === "f64") b.emit(`  printf("%g\\n", ${v.code});`);
        else if (v.type === "bool") b.emit(`  printf("%s\\n", (${v.code}) ? "true" : "false");`);
        else b.emit(`  printf("%lld\\n", ${v.code});`);
        return;
      }
      case "assignment": {
        const slot = b.lookup(stmt.name);
        if (stmt.operator === "=") {
          const v = this.genExpr(b, stmt.value);
          b.emit(`  ${slot.varName} = ${this.convert(v, slot.type).code};`);
        } else {
          const rhs = this.genExpr(b, stmt.value);
          const op = stmt.operator.slice(0, -1);
          const target: ResolvedType = slot.type === "f64" || rhs.type === "f64" ? "f64" : "i64";
          const current: Operand = { code: slot.varName, type: slot.type };
          const a = this.convert(current, target), c = this.convert(rhs, target);
          b.emit(`  ${slot.varName} = ((${a.code}) ${op} (${c.code}));`);
        }
        return;
      }
      case "expression": {
        const v = this.genExpr(b, stmt.value);
        b.emit(`  ${v.code};`);
        return;
      }
      case "return": {
        if (stmt.value && b.returnType !== "void") {
          const v = this.genExpr(b, stmt.value);
          b.emit(`  return ${this.convert(v, b.returnType).code};`);
        } else {
          b.emit("  return;");
        }
        return;
      }
      case "block": {
        this.braced(b, stmt.statements);
        return;
      }
      case "if": {
        const cond = this.genExpr(b, stmt.condition);
        b.emit(`  if (${cond.code}) {`);
        this.genBlock(b, stmt.thenBranch);
        if (stmt.elseBranch) {
          b.emit("  } else {");
          this.genBlock(b, stmt.elseBranch);
        }
        b.emit("  }");
        return;
      }
      case "while": {
        const cond = this.genExpr(b, stmt.condition);
        b.emit(`  while (${cond.code}) {`);
        this.genBlock(b, stmt.body);
        b.emit("  }");
        return;
      }
    }
  }

  fnSignature(fn: FunctionDecl, withNames: boolean, b?: CBuilder): { text: string; paramVars: string[] } {
    const sig = this.sigs.get(fn.name)!;
    const paramVars: string[] = [];
    const parts = sig.params.map((p, i) => {
      if (withNames && b) {
        const varName = b.freshVar(fn.params[i].name);
        paramVars.push(varName);
        return `${C_TYPE[p.type]} ${varName}`;
      }
      return C_TYPE[p.type];
    });
    return { text: `${C_TYPE[sig.returnType]} kr_fn_${fn.name}(${parts.length ? parts.join(", ") : "void"})`, paramVars };
  }

  genFunction(fn: FunctionDecl): string[] {
    const b = new CBuilder();
    b.returnType = this.sigs.get(fn.name)!.returnType;
    const { text, paramVars } = this.fnSignature(fn, true, b);
    fn.params.forEach((p, i) => {
      b.bind(p.name, { varName: paramVars[i], type: this.sigs.get(fn.name)!.params[i].type });
    });
    for (const stmt of fn.body) this.genStatement(b, stmt);
    return [`${text} {`, ...b.lines, "}"];
  }

  genMain(program: Program): string[] {
    const b = new CBuilder();
    b.returnType = "void";
    for (const stmt of program.statements) this.genStatement(b, stmt);
    return ["int main(void) {", ...b.lines, "  return 0;", "}"];
  }
}

export function emitC(program: Program): string {
  checkProgram(program);
  const gen = new CModule();
  for (const fn of program.functions) {
    gen.sigs.set(fn.name, {
      params: fn.params.map((p) => ({ name: p.name, type: p.type.name as ResolvedType })),
      returnType: fn.returnType.name as ResolvedType,
    });
  }
  const prototypes = program.functions.map((fn) => `${gen.fnSignature(fn, false).text};`);
  const definitions = program.functions.flatMap((fn) => gen.genFunction(fn));
  const main = gen.genMain(program);

  const header = [
    "/* Krypton v0.2 generated C11. Runtime helpers are declared here and",
    "   implemented in runtime/krypton_runtime.c (linked by the build command). */",
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    "#include <stdbool.h>",
    "#include <math.h>",
    "char *kr_sha256_hex(const char *input);",
    "long long kr_abs_i64(long long x);",
    "long long kr_min_i64(long long a, long long b);",
    "long long kr_max_i64(long long a, long long b);",
    "double kr_min_f64(double a, double b);",
    "double kr_max_f64(double a, double b);",
    "long long kr_len_str(const char *s);",
    "",
    ...prototypes,
    ...(prototypes.length ? [""] : []),
  ];
  return [...header, ...definitions, ...(definitions.length ? [""] : []), ...main, ""].join("\n");
}
