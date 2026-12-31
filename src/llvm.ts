import { Expr, FunctionDecl, Program, ResolvedType, Statement } from "./ast";
import { checkProgram } from "./semantic";

/**
 * LLVM IR emitter for Krypton v0.2.
 *
 * Fixes over the v0.1 emitter: integer/float conversions are real
 * instructions (the old code spliced `sitofp ...` into operand position,
 * which is invalid IR), strings are printed with a "%s\n" format rather
 * than being used as the format string themselves (which allowed `%`
 * sequences in user strings to be interpreted by printf), string
 * equality compares contents via strcmp, booleans print as true/false,
 * and functions / control flow / short-circuit logical operators are
 * emitted with proper basic blocks and phi nodes.
 *
 * Requires an opaque-pointer LLVM (LLVM 15+ / Clang 17+ per the project
 * baseline) to turn the IR into a native executable.
 */

type LlvmType = "i64" | "double" | "ptr" | "i1" | "void";

const LLVM_TYPE: Record<ResolvedType, LlvmType> = {
  i64: "i64", f64: "double", string: "ptr", bool: "i1", void: "void",
};

interface Operand { value: string; type: ResolvedType; }
interface FnSig { params: ResolvedType[]; returnType: ResolvedType; }
interface Slot { ptr: string; type: ResolvedType; }

class Builder {
  lines: string[] = ["entry:"];
  currentLabel = "entry";
  dead = false;
  scopes: Map<string, Slot>[] = [new Map()];
  constructor(private readonly module: ModuleGen) {}

  temp(): string { return `%v${this.module.nextId()}`; }
  slotName(): string { return `%slot${this.module.nextId()}`; }
  label(): string { return `L${this.module.nextId()}`; }

  emit(line: string): void {
    if (!this.dead) this.lines.push(line);
  }

  startBlock(label: string): void {
    this.dead = false;
    this.currentLabel = label;
    this.lines.push(`${label}:`);
  }

  branch(label: string): void {
    this.emit(`  br label %${label}`);
    this.dead = true;
  }

  condBranch(cond: string, whenTrue: string, whenFalse: string): void {
    this.emit(`  br i1 ${cond}, label %${whenTrue}, label %${whenFalse}`);
    this.dead = true;
  }

  pushScope(): void { this.scopes.push(new Map()); }
  popScope(): void { this.scopes.pop(); }

  bind(name: string, slot: Slot): void {
    this.scopes[this.scopes.length - 1].set(name, slot);
  }

  lookup(name: string): Slot {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i].get(name);
      if (s) return s;
    }
    throw new Error(`internal error: unbound variable ${name} in LLVM emitter`);
  }
}

class ModuleGen {
  globals: string[] = [];
  private idCounter = 0;
  private strCounter = 0;
  sigs = new Map<string, FnSig>();

  nextId(): number { return this.idCounter++; }

  stringConstant(value: string): string {
    const name = `@.str${this.strCounter++}`;
    const bytes = new TextEncoder().encode(value);
    const escaped = Array.from(bytes, (b) => `\\${b.toString(16).padStart(2, "0")}`).join("") + "\\00";
    this.globals.push(`${name} = private unnamed_addr constant [${bytes.length + 1} x i8] c"${escaped}"`);
    return name;
  }

  convert(b: Builder, operand: Operand, target: ResolvedType): Operand {
    if (operand.type === target) return operand;
    const out = b.temp();
    if (operand.type === "i64" && target === "f64") {
      b.emit(`  ${out} = sitofp i64 ${operand.value} to double`);
    } else if (operand.type === "f64" && target === "i64") {
      b.emit(`  ${out} = fptosi double ${operand.value} to i64`);
    } else {
      return operand; // checker prevents other conversions
    }
    return { value: out, type: target };
  }

  load(b: Builder, slot: Slot): Operand {
    const out = b.temp();
    b.emit(`  ${out} = load ${LLVM_TYPE[slot.type]}, ptr ${slot.ptr}`);
    return { value: out, type: slot.type };
  }

  binaryValues(b: Builder, op: string, l: Operand, r: Operand): Operand {
    const numeric = (t: ResolvedType) => t === "i64" || t === "f64";
    if ((op === "==" || op === "!=") && l.type === "string" && r.type === "string") {
      const cmp = b.temp();
      b.emit(`  ${cmp} = call i32 @strcmp(ptr ${l.value}, ptr ${r.value})`);
      const out = b.temp();
      b.emit(`  ${out} = icmp ${op === "==" ? "eq" : "ne"} i32 ${cmp}, 0`);
      return { value: out, type: "bool" };
    }
    if (op === "==" || op === "!=") {
      if (l.type === "bool" && r.type === "bool") {
        const out = b.temp();
        b.emit(`  ${out} = icmp ${op === "==" ? "eq" : "ne"} i1 ${l.value}, ${r.value}`);
        return { value: out, type: "bool" };
      }
      const target: ResolvedType = l.type === "f64" || r.type === "f64" ? "f64" : "i64";
      const a = this.convert(b, l, target), c = this.convert(b, r, target);
      const out = b.temp();
      if (target === "f64") {
        b.emit(`  ${out} = fcmp ${op === "==" ? "oeq" : "one"} double ${a.value}, ${c.value}`);
      } else {
        b.emit(`  ${out} = icmp ${op === "==" ? "eq" : "ne"} i64 ${a.value}, ${c.value}`);
      }
      return { value: out, type: "bool" };
    }
    if (numeric(l.type) && numeric(r.type)) {
      const ordering = op === "<" || op === "<=" || op === ">" || op === ">=";
      const target: ResolvedType = l.type === "f64" || r.type === "f64" ? "f64" : "i64";
      const a = this.convert(b, l, target), c = this.convert(b, r, target);
      const out = b.temp();
      if (ordering) {
        if (target === "f64") {
          const pred = ({ "<": "olt", "<=": "ole", ">": "ogt", ">=": "oge" } as const)[op as "<" | "<=" | ">" | ">="];
          b.emit(`  ${out} = fcmp ${pred} double ${a.value}, ${c.value}`);
        } else {
          const pred = ({ "<": "slt", "<=": "sle", ">": "sgt", ">=": "sge" } as const)[op as "<" | "<=" | ">" | ">="];
          b.emit(`  ${out} = icmp ${pred} i64 ${a.value}, ${c.value}`);
        }
        return { value: out, type: "bool" };
      }
      if (target === "f64") {
        const fop = ({ "+": "fadd", "-": "fsub", "*": "fmul", "/": "fdiv" } as const)[op as "+" | "-" | "*" | "/"];
        b.emit(`  ${out} = ${fop} double ${a.value}, ${c.value}`);
        return { value: out, type: "f64" };
      }
      const iop = ({ "+": "add", "-": "sub", "*": "mul", "/": "sdiv", "%": "srem" } as const)[op as "+" | "-" | "*" | "/" | "%"];
      b.emit(`  ${out} = ${iop} i64 ${a.value}, ${c.value}`);
      return { value: out, type: "i64" };
    }
    throw new Error(`internal error: unsupported binary operands for '${op}'`);
  }

  genExpr(b: Builder, expr: Expr): Operand {
    switch (expr.kind) {
      case "number":
        // Keep the original lexeme for floats so `7.0` stays a floating
        // literal in LLVM instead of collapsing to the integer `7`.
        return expr.isFloat
          ? { value: expr.raw, type: "f64" }
          : { value: expr.raw, type: "i64" };
      case "string":
        return { value: this.stringConstant(expr.value), type: "string" };
      case "bool":
        return { value: expr.value ? "true" : "false", type: "bool" };
      case "variable":
        return this.load(b, b.lookup(expr.name));
      case "unary": {
        const v = this.genExpr(b, expr.operand);
        const out = b.temp();
        if (expr.operator === "!") {
          b.emit(`  ${out} = xor i1 ${v.value}, true`);
          return { value: out, type: "bool" };
        }
        if (v.type === "f64") b.emit(`  ${out} = fneg double ${v.value}`);
        else b.emit(`  ${out} = sub i64 0, ${v.value}`);
        return { value: out, type: v.type };
      }
      case "binary": {
        if (expr.operator === "&&" || expr.operator === "||") return this.genLogical(b, expr);
        const l = this.genExpr(b, expr.left);
        const r = this.genExpr(b, expr.right);
        return this.binaryValues(b, expr.operator, l, r);
      }
      case "call":
        return this.genCall(b, expr);
    }
  }

  private genLogical(b: Builder, expr: Extract<Expr, { kind: "binary" }>): Operand {
    const isAnd = expr.operator === "&&";
    const left = this.genExpr(b, expr.left);
    const rhsLabel = b.label();
    const shortLabel = b.label();
    const joinLabel = b.label();
    if (isAnd) b.condBranch(left.value, rhsLabel, shortLabel);
    else b.condBranch(left.value, shortLabel, rhsLabel);

    b.startBlock(rhsLabel);
    const right = this.genExpr(b, expr.right);
    const rhsBlock = b.currentLabel;
    b.branch(joinLabel);

    b.startBlock(shortLabel);
    const shortBlock = b.currentLabel;
    b.branch(joinLabel);

    b.startBlock(joinLabel);
    const out = b.temp();
    const shortValue = isAnd ? "false" : "true";
    b.emit(`  ${out} = phi i1 [ ${shortValue}, %${shortBlock} ], [ ${right.value}, %${rhsBlock} ]`);
    return { value: out, type: "bool" };
  }

  private genCall(b: Builder, expr: Extract<Expr, { kind: "call" }>): Operand {
    const name = expr.callee;
    const args = expr.args.map((a) => this.genExpr(b, a));
    const out = b.temp();
    switch (name) {
      case "len":
        b.emit(`  ${out} = call i64 @strlen(ptr ${args[0].value})`);
        return { value: out, type: "i64" };
      case "sha256":
        b.emit(`  ${out} = call ptr @kr_sha256_hex(ptr ${args[0].value})`);
        return { value: out, type: "string" };
      case "abs": {
        if (args[0].type === "f64") {
          b.emit(`  ${out} = call double @fabs(double ${args[0].value})`);
        } else {
          const neg = b.temp();
          b.emit(`  ${neg} = sub i64 0, ${args[0].value}`);
          const cond = b.temp();
          b.emit(`  ${cond} = icmp slt i64 ${args[0].value}, 0`);
          b.emit(`  ${out} = select i1 ${cond}, i64 ${neg}, i64 ${args[0].value}`);
        }
        return { value: out, type: args[0].type };
      }
      case "min": case "max": {
        const isMin = name === "min";
        const t = args[0].type;
        const cond = b.temp();
        if (t === "f64") {
          b.emit(`  ${cond} = fcmp ${isMin ? "olt" : "ogt"} double ${args[0].value}, ${args[1].value}`);
        } else {
          b.emit(`  ${cond} = icmp ${isMin ? "slt" : "sgt"} i64 ${args[0].value}, ${args[1].value}`);
        }
        b.emit(`  ${out} = select i1 ${cond}, ${LLVM_TYPE[t]} ${args[0].value}, ${LLVM_TYPE[t]} ${args[1].value}`);
        return { value: out, type: t };
      }
      case "i64": case "f64": {
        const target: ResolvedType = name === "i64" ? "i64" : "f64";
        return this.convert(b, args[0], target);
      }
      default: {
        const sig = this.sigs.get(name);
        if (!sig) throw new Error(`internal error: unknown function ${name} in LLVM emitter`);
        const rendered = args.map((a, i) => {
          const converted = this.convert(b, a, sig.params[i]);
          return `${LLVM_TYPE[converted.type]} ${converted.value}`;
        });
        const ret = LLVM_TYPE[sig.returnType];
        if (sig.returnType === "void") {
          b.emit(`  call void @${name}(${rendered.join(", ")})`);
          return { value: "", type: "void" };
        }
        b.emit(`  ${out} = call ${ret} @${name}(${rendered.join(", ")})`);
        return { value: out, type: sig.returnType };
      }
    }
  }

  genStatements(b: Builder, stmts: Statement[], returnType: ResolvedType): void {
    for (const stmt of stmts) this.genStatement(b, stmt, returnType);
  }

  private genBlock(b: Builder, stmts: Statement[], returnType: ResolvedType): void {
    b.pushScope();
    this.genStatements(b, stmts, returnType);
    b.popScope();
  }

  private genStatement(b: Builder, stmt: Statement, returnType: ResolvedType): void {
    switch (stmt.kind) {
      case "declaration": {
        if (b.dead) return;
        const v = this.genExpr(b, stmt.value);
        if (b.dead) return;
        const ptr = b.slotName();
        b.emit(`  ${ptr} = alloca ${LLVM_TYPE[v.type]}`);
        b.emit(`  store ${LLVM_TYPE[v.type]} ${v.value}, ptr ${ptr}`);
        b.bind(stmt.name, { ptr, type: v.type });
        return;
      }
      case "say": {
        if (b.dead) return;
        const v = this.genExpr(b, stmt.value);
        if (b.dead) return;
        if (v.type === "string") {
          b.emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.str, ptr ${v.value})`);
        } else if (v.type === "f64") {
          b.emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.double, double ${v.value})`);
        } else if (v.type === "bool") {
          const sel = b.temp();
          b.emit(`  ${sel} = select i1 ${v.value}, ptr @.str.true, ptr @.str.false`);
          b.emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.str, ptr ${sel})`);
        } else {
          b.emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.int, i64 ${v.value})`);
        }
        return;
      }
      case "assignment": {
        if (b.dead) return;
        const slot = b.lookup(stmt.name);
        if (stmt.operator === "=") {
          const v = this.genExpr(b, stmt.value);
          const converted = this.convert(b, v, slot.type);
          b.emit(`  store ${LLVM_TYPE[slot.type]} ${converted.value}, ptr ${slot.ptr}`);
        } else {
          const current = this.load(b, slot);
          const rhs = this.genExpr(b, stmt.value);
          const result = this.binaryValues(b, stmt.operator[0], current, rhs);
          const converted = this.convert(b, result, slot.type);
          b.emit(`  store ${LLVM_TYPE[slot.type]} ${converted.value}, ptr ${slot.ptr}`);
        }
        return;
      }
      case "expression": {
        if (b.dead) return;
        this.genExpr(b, stmt.value);
        return;
      }
      case "return": {
        if (b.dead) return;
        if (stmt.value && returnType !== "void") {
          const v = this.genExpr(b, stmt.value);
          const converted = this.convert(b, v, returnType);
          b.emit(`  ret ${LLVM_TYPE[returnType]} ${converted.value}`);
        } else {
          b.emit(`  ret void`);
        }
        b.dead = true;
        return;
      }
      case "block": {
        if (b.dead) return;
        this.genBlock(b, stmt.statements, returnType);
        return;
      }
      case "if": {
        if (b.dead) return;
        const cond = this.genExpr(b, stmt.condition);
        const thenLabel = b.label();
        const elseLabel = b.label();
        const joinLabel = b.label();
        b.condBranch(cond.value, thenLabel, elseLabel);
        b.startBlock(thenLabel);
        this.genBlock(b, stmt.thenBranch, returnType);
        const thenFalls = !b.dead;
        if (!b.dead) b.branch(joinLabel);
        b.startBlock(elseLabel);
        if (stmt.elseBranch) this.genBlock(b, stmt.elseBranch, returnType);
        const elseFalls = !b.dead;
        if (!b.dead) b.branch(joinLabel);
        if (thenFalls || elseFalls) b.startBlock(joinLabel);
        return;
      }
      case "while": {
        if (b.dead) return;
        const condLabel = b.label();
        const bodyLabel = b.label();
        const exitLabel = b.label();
        b.branch(condLabel);
        b.startBlock(condLabel);
        const cond = this.genExpr(b, stmt.condition);
        b.condBranch(cond.value, bodyLabel, exitLabel);
        b.startBlock(bodyLabel);
        this.genBlock(b, stmt.body, returnType);
        if (!b.dead) b.branch(condLabel);
        b.startBlock(exitLabel);
        return;
      }
    }
  }

  genFunction(fn: FunctionDecl): string {
    const sig = this.sigs.get(fn.name)!;
    const b = new Builder(this);
    const params = fn.params.map((p, i) => `${LLVM_TYPE[sig.params[i]]} %a${i}`);
    fn.params.forEach((p, i) => {
      const ptr = b.slotName();
      b.emit(`  ${ptr} = alloca ${LLVM_TYPE[sig.params[i]]}`);
      b.emit(`  store ${LLVM_TYPE[sig.params[i]]} %a${i}, ptr ${ptr}`);
      b.bind(p.name, { ptr, type: sig.params[i] });
    });
    this.genStatements(b, fn.body, sig.returnType);
    if (!b.dead) {
      if (sig.returnType === "void") b.emit("  ret void");
      else b.emit("  unreachable");
    }
    return `define ${LLVM_TYPE[sig.returnType]} @${fn.name}(${params.join(", ")}) {\n${b.lines.join("\n")}\n}`;
  }

  genMain(program: Program): string {
    const b = new Builder(this);
    this.genStatements(b, program.statements, "void");
    if (!b.dead) b.emit("  ret i32 0");
    return `define i32 @main() {\n${b.lines.join("\n")}\n}`;
  }
}

export function emitLLVM(program: Program): string {
  checkProgram(program);
  const gen = new ModuleGen();
  for (const fn of program.functions) {
    gen.sigs.set(fn.name, {
      params: fn.params.map((p) => p.type.name as ResolvedType),
      returnType: fn.returnType.name as ResolvedType,
    });
  }
  const fnText = program.functions.map((fn) => gen.genFunction(fn));
  const mainText = gen.genMain(program);

  const header = [
    "; Krypton v0.2 LLVM IR (opaque pointers; requires LLVM 15+)",
    "declare i32 @printf(ptr, ...)",
    "declare i64 @strlen(ptr)",
    "declare i32 @strcmp(ptr, ptr)",
    "declare double @fabs(double)",
    "declare ptr @kr_sha256_hex(ptr)",
    '@.fmt.int = private unnamed_addr constant [5 x i8] c"%ld\\0A\\00"',
    '@.fmt.double = private unnamed_addr constant [4 x i8] c"%g\\0A\\00"',
    '@.fmt.str = private unnamed_addr constant [4 x i8] c"%s\\0A\\00"',
    '@.str.true = private unnamed_addr constant [5 x i8] c"true\\00"',
    '@.str.false = private unnamed_addr constant [6 x i8] c"false\\00"',
    ...gen.globals,
    "",
  ];
  return [...header, ...fnText, ...(fnText.length ? [""] : []), mainText, ""].join("\n");
}
