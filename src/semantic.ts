import {
  Expr, FunctionDecl, Program, ResolvedType, Statement, TypeRef,
} from "./ast";
import { KryptonError } from "./token";

/**
 * Static checker for Krypton v0.2: scoped name resolution, concrete
 * numeric typing (`i64` / `f64`), function signatures, return checking,
 * and the ownership (move) analysis.
 *
 * Ownership model implemented here (see OWNERSHIP-AND-BORROWING.md):
 *  - `i64`, `f64` and `bool` are Copy types: using a variable copies it.
 *  - `string` is a move-only owned type: storing it into a variable,
 *    passing it by value to a user function, or returning it transfers
 *    ownership and invalidates the source variable. Any later use is
 *    KRY4001 (use after move). Reassigning the variable reinitialises it.
 *  - Branching constructs merge moved-state conservatively (a variable
 *    moved on either path is considered moved afterwards); loop bodies
 *    are analysed for a second iteration so a move inside a loop that
 *    would repeat is rejected.
 *  - `const` variables may not be assigned (KRY3009).
 * Explicit `&`/`&mut` borrowing syntax is a later milestone and is not
 * accepted by the parser yet, rather than being parsed and ignored.
 */
export interface CheckResult {
  warnings: string[];
}

interface FnSig {
  name: string;
  params: { name: string; type: ResolvedType }[];
  returnType: ResolvedType;
  builtin?: string;
  line: number;
  column: number;
}

interface Symbol {
  name: string;
  type: ResolvedType;
  mutable: boolean;
  kind: "variable" | "parameter";
  moved: boolean;
  used: boolean;
  line: number;
  column: number;
}

const COPY_TYPES: ReadonlySet<ResolvedType> = new Set(["i64", "f64", "bool"]);
const NUMERIC: ReadonlySet<ResolvedType> = new Set(["i64", "f64"]);

export const BUILTIN_NAMES: readonly string[] = ["len", "sha256", "abs", "min", "max", "i64", "f64"];

function err(message: string, line: number, column: number, code: string): never {
  throw new KryptonError(message, line, column, code);
}

export function checkProgram(program: Program): void {
  checkProgramDetailed(program);
}

export function checkProgramDetailed(program: Program): CheckResult {
  return new Checker(program).run();
}

class Checker {
  private functions = new Map<string, FnSig>();
  private scopes: Map<string, Symbol>[] = [];
  private warnings: string[] = [];
  private currentReturn: ResolvedType | null = null;

  constructor(private readonly program: Program) {}

  run(): CheckResult {
    this.registerBuiltins();
    for (const fn of this.program.functions) this.registerFunction(fn);

    this.scopes = [new Map()];
    this.currentReturn = null;
    this.checkStatements(this.program.statements);
    this.popScope();

    for (const fn of this.program.functions) this.checkFunction(fn);

    return { warnings: [...new Set(this.warnings)] };
  }

  private registerBuiltins(): void {
    const b = (name: string, params: ResolvedType[], ret: ResolvedType) =>
      this.functions.set(name, { name, params: params.map((t, i) => ({ name: `arg${i}`, type: t })), returnType: ret, builtin: name, line: 1, column: 1 });
    // Overloaded builtins (abs/min/max and the casts) carry a placeholder
    // signature; their arguments are checked specially in inferCall.
    b("len", ["string"], "i64");
    b("sha256", ["string"], "string");
    b("abs", ["i64"], "i64");
    b("min", ["i64", "i64"], "i64");
    b("max", ["i64", "i64"], "i64");
    b("i64", ["i64"], "i64");
    b("f64", ["f64"], "f64");
  }

  private resolveType(ref: TypeRef, context: "let" | "param" | "return"): ResolvedType {
    if (ref.name === "number" && context !== "let") {
      err(`Type 'number' is ambiguous for a ${context}; use 'i64' or 'f64' explicitly`, ref.line, ref.column, "KRY3004");
    }
    return ref.name as ResolvedType;
  }

  private registerFunction(fn: FunctionDecl): void {
    if (fn.name === "main") err("Function name 'main' is reserved for the program entry point", fn.line, fn.column, "KRY3017");
    if (this.functions.has(fn.name)) {
      const existing = this.functions.get(fn.name)!;
      const what = existing.builtin ? `Built-in function '${fn.name}' cannot be redefined` : `Function '${fn.name}' is already declared`;
      err(what, fn.line, fn.column, "KRY3017");
    }
    const seen = new Set<string>();
    const params = fn.params.map((p) => {
      if (seen.has(p.name)) err(`Duplicate parameter '${p.name}'`, p.line, p.column, "KRY3016");
      seen.add(p.name);
      if (BUILTIN_NAMES.includes(p.name)) err(`Parameter name '${p.name}' conflicts with a built-in function`, p.line, p.column, "KRY3003");
      return { name: p.name, type: this.resolveType(p.type, "param") };
    });
    this.functions.set(fn.name, {
      name: fn.name, params,
      returnType: this.resolveType(fn.returnType, "return"),
      line: fn.line, column: fn.column,
    });
  }

  private checkFunction(fn: FunctionDecl): void {
    const sig = this.functions.get(fn.name)!;
    this.scopes = [new Map()];
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i];
      this.scopes[0].set(p.name, {
        name: p.name, type: sig.params[i].type, mutable: true, kind: "parameter",
        moved: false, used: false, line: p.line, column: p.column,
      });
    }
    this.currentReturn = sig.returnType;
    this.checkStatements(fn.body);
    this.popScope();
    this.currentReturn = null;
    if (sig.returnType !== "void" && !this.blockDefinitelyReturns(fn.body)) {
      err(`Function '${fn.name}' must return a value of type ${sig.returnType} on every path`, fn.line, fn.column, "KRY3012");
    }
  }

  private stmtDefinitelyReturns(stmt: Statement): boolean {
    if (stmt.kind === "return") return stmt.value !== undefined;
    if (stmt.kind === "block") return stmt.statements.some((s) => this.stmtDefinitelyReturns(s));
    if (stmt.kind === "if" && stmt.elseBranch) {
      return stmt.thenBranch.some((s) => this.stmtDefinitelyReturns(s))
        && stmt.elseBranch.some((s) => this.stmtDefinitelyReturns(s));
    }
    return false;
  }

  private blockDefinitelyReturns(stmts: Statement[]): boolean {
    return stmts.some((s) => this.stmtDefinitelyReturns(s));
  }

  // ---- scopes ----

  private pushScope(): void { this.scopes.push(new Map()); }

  private popScope(): void {
    const scope = this.scopes.pop()!;
    for (const sym of scope.values()) {
      if (!sym.used && !sym.name.startsWith("_")) {
        const what = sym.kind === "parameter" ? "parameter" : "variable";
        this.warnings.push(`KRYW001 at ${sym.line}:${sym.column}: unused ${what} '${sym.name}'`);
      }
    }
  }

  private lookup(name: string): Symbol | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const sym = this.scopes[i].get(name);
      if (sym) return sym;
    }
    return undefined;
  }

  private allSymbols(): Symbol[] {
    const out: Symbol[] = [];
    for (const scope of this.scopes) for (const sym of scope.values()) out.push(sym);
    return out;
  }

  private snapshotMoved(): Map<Symbol, boolean> {
    return new Map(this.allSymbols().map((s) => [s, s.moved]));
  }

  private restoreMoved(snap: Map<Symbol, boolean>): void {
    for (const [sym, moved] of snap) sym.moved = moved;
  }

  // ---- statements ----

  private checkStatements(stmts: Statement[]): void {
    for (const stmt of stmts) this.checkStatement(stmt);
  }

  private checkBlock(stmts: Statement[]): void {
    this.pushScope();
    this.checkStatements(stmts);
    this.popScope();
  }

  private checkStatement(stmt: Statement): void {
    switch (stmt.kind) {
      case "declaration": {
        const scope = this.scopes[this.scopes.length - 1];
        if (scope.has(stmt.name)) err(`Variable '${stmt.name}' is already declared in this scope`, stmt.line, stmt.column, "KRY3003");
        if (this.functions.has(stmt.name)) err(`Variable '${stmt.name}' conflicts with a function of the same name`, stmt.line, stmt.column, "KRY3003");
        // The new variable is deliberately not yet in scope for its own
        // initializer: `let x = x` refers to an outer x (or is an error).
        const actual = this.infer(stmt.value, true);
        if (actual === "void") err("Cannot use a void value as a variable initializer", stmt.value.line, stmt.value.column, "KRY3014");
        let concrete: ResolvedType = actual;
        if (stmt.declaredType) {
          if (stmt.declaredType.name === "number") {
            if (!NUMERIC.has(actual)) {
              err(`Cannot assign ${actual} to number`, stmt.line, stmt.column, "KRY3004");
            }
          } else {
            concrete = stmt.declaredType.name as ResolvedType;
            if (concrete === "void") err("A variable cannot have type void", stmt.declaredType.line, stmt.declaredType.column, "KRY3004");
            if (concrete !== actual) err(`Cannot assign ${actual} to ${concrete}`, stmt.line, stmt.column, "KRY3004");
          }
        }
        scope.set(stmt.name, {
          name: stmt.name, type: concrete, mutable: stmt.mutable, kind: "variable",
          moved: false, used: false, line: stmt.line, column: stmt.column,
        });
        return;
      }
      case "say": {
        const t = this.infer(stmt.value, false);
        if (t === "void") err("Cannot say a void value", stmt.value.line, stmt.value.column, "KRY3014");
        return;
      }
      case "assignment": {
        const sym = this.lookup(stmt.name);
        if (!sym) err(`Unknown variable '${stmt.name}'`, stmt.line, stmt.column, "KRY3015");
        if (!sym.mutable) err(`Cannot assign to const variable '${stmt.name}'`, stmt.line, stmt.column, "KRY3009");
        sym.used = true;
        if (stmt.operator === "=") {
          const actual = this.infer(stmt.value, true);
          if (actual === "void") err("Cannot assign a void value", stmt.value.line, stmt.value.column, "KRY3014");
          if (actual !== sym.type) err(`Cannot assign ${actual} to ${sym.type}`, stmt.line, stmt.column, "KRY3004");
          sym.moved = false; // assignment (re)initialises the variable
        } else {
          if (sym.moved) err(`Use of moved value '${stmt.name}'`, stmt.line, stmt.column, "KRY4001");
          if (!NUMERIC.has(sym.type)) err(`Operator '${stmt.operator}' requires a numeric variable`, stmt.line, stmt.column, "KRY3002");
          const rhs = this.infer(stmt.value, false);
          if (!NUMERIC.has(rhs)) err(`Operator '${stmt.operator}' requires numeric operands`, stmt.value.line, stmt.value.column, "KRY3002");
          if (stmt.operator === "%=" && (sym.type !== "i64" || rhs !== "i64")) {
            err("Operator '%=' requires i64 operands", stmt.line, stmt.column, "KRY3002");
          }
          if ((stmt.operator === "/=" || stmt.operator === "%=") && stmt.value.kind === "number" && stmt.value.value === 0) {
            err("Division by zero", stmt.value.line, stmt.value.column, "KRY3005");
          }
          const result: ResolvedType = sym.type === "f64" || rhs === "f64" ? "f64" : "i64";
          if (result !== sym.type) {
            err(`Cannot assign ${result} result of '${stmt.operator}' to ${sym.type}; use an explicit cast such as f64(...)`, stmt.line, stmt.column, "KRY3004");
          }
        }
        return;
      }
      case "expression": {
        this.infer(stmt.value, false);
        return;
      }
      case "if": {
        const cond = this.infer(stmt.condition, false);
        if (cond !== "bool") err(`If condition must be bool, got ${cond}`, stmt.condition.line, stmt.condition.column, "KRY3019");
        const before = this.snapshotMoved();
        this.checkBlock(stmt.thenBranch);
        const afterThen = this.snapshotMoved();
        this.restoreMoved(before);
        if (stmt.elseBranch) this.checkBlock(stmt.elseBranch);
        const afterElse = this.snapshotMoved();
        for (const sym of before.keys()) {
          sym.moved = (afterThen.get(sym) ?? false) || (afterElse.get(sym) ?? false);
        }
        return;
      }
      case "while": {
        const cond = this.infer(stmt.condition, false);
        if (cond !== "bool") err(`While condition must be bool, got ${cond}`, stmt.condition.line, stmt.condition.column, "KRY3019");
        const before = this.snapshotMoved();
        this.checkBlock(stmt.body);
        const afterFirst = this.snapshotMoved();
        // A loop body may run more than once: re-check it starting from
        // the state produced by the first iteration, so a move that
        // would repeat (e.g. moving the same string every iteration,
        // whose source is already moved by iteration two) is rejected.
        this.restoreMoved(afterFirst);
        this.checkBlock(stmt.body);
        const afterSecond = this.snapshotMoved();
        for (const sym of before.keys()) {
          sym.moved = (before.get(sym) ?? false) || (afterFirst.get(sym) ?? false) || (afterSecond.get(sym) ?? false);
        }
        return;
      }
      case "return": {
        if (this.currentReturn === null) err("Return statement outside a function", stmt.line, stmt.column, "KRY3008");
        if (stmt.value) {
          if (this.currentReturn === "void") err("Cannot return a value from a void function", stmt.line, stmt.column, "KRY3008");
          const t = this.infer(stmt.value, true);
          if (t !== this.currentReturn) err(`Cannot return ${t} from a function declared to return ${this.currentReturn}`, stmt.line, stmt.column, "KRY3008");
        } else if (this.currentReturn !== "void") {
          err(`Missing return value of type ${this.currentReturn}`, stmt.line, stmt.column, "KRY3008");
        }
        return;
      }
      case "block": {
        this.checkBlock(stmt.statements);
        return;
      }
    }
  }

  // ---- expressions ----

  /** `moveRoot` transfers ownership when the expression root is a string variable. */
  private infer(expr: Expr, moveRoot: boolean): ResolvedType {
    switch (expr.kind) {
      case "number": {
        if (expr.isFloat) {
          if (!Number.isFinite(expr.value)) err(`Floating-point literal '${expr.raw}' is out of range`, expr.line, expr.column, "KRY3002");
          return "f64";
        }
        if (BigInt(expr.raw) > 9223372036854775807n) {
          err(`Integer literal '${expr.raw}' exceeds the i64 range`, expr.line, expr.column, "KRY3002");
        }
        return "i64";
      }
      case "string": return "string";
      case "bool": return "bool";
      case "variable": {
        const sym = this.lookup(expr.name);
        if (!sym) err(`Unknown variable '${expr.name}'`, expr.line, expr.column, "KRY3001");
        sym.used = true;
        if (sym.moved) {
          err(`Use of moved value '${expr.name}'; it was transferred earlier. Reassign it before use, or use a copy construct in a later milestone`, expr.line, expr.column, "KRY4001");
        }
        if (moveRoot && !COPY_TYPES.has(sym.type)) sym.moved = true;
        return sym.type;
      }
      case "unary": {
        const t = this.infer(expr.operand, false);
        if (expr.operator === "-") {
          if (!NUMERIC.has(t)) err(`Unary '-' requires a numeric operand, got ${t}`, expr.line, expr.column, "KRY3018");
          return t;
        }
        if (t !== "bool") err(`Unary '!' requires a bool operand, got ${t}`, expr.line, expr.column, "KRY3018");
        return "bool";
      }
      case "binary": return this.inferBinary(expr);
      case "call": return this.inferCall(expr);
    }
  }

  private inferBinary(expr: Extract<Expr, { kind: "binary" }>): ResolvedType {
    const op = expr.operator;
    if (op === "&&" || op === "||") {
      const l = this.infer(expr.left, false);
      const r = this.infer(expr.right, false);
      if (l !== "bool" || r !== "bool") err(`Operator '${op}' requires bool operands, got ${l} and ${r}`, expr.line, expr.column, "KRY3002");
      return "bool";
    }
    const l = this.infer(expr.left, false);
    const r = this.infer(expr.right, false);
    if (op === "==" || op === "!=") {
      if (NUMERIC.has(l) && NUMERIC.has(r)) return "bool";
      if (l === r && (l === "string" || l === "bool")) return "bool";
      err(`Cannot compare ${l} and ${r} with '${op}'`, expr.line, expr.column, "KRY3002");
    }
    if (op === "<" || op === "<=" || op === ">" || op === ">=") {
      if (NUMERIC.has(l) && NUMERIC.has(r)) return "bool";
      err(`Operator '${op}' requires numeric operands, got ${l} and ${r}`, expr.line, expr.column, "KRY3002");
    }
    // Arithmetic.
    if (!NUMERIC.has(l) || !NUMERIC.has(r)) {
      err(`Arithmetic operator '${op}' requires numeric operands, got ${l} and ${r}`, expr.line, expr.column, "KRY3002");
    }
    if (op === "%" && (l !== "i64" || r !== "i64")) {
      err("Operator '%' requires i64 operands; use f64(...) if needed", expr.line, expr.column, "KRY3002");
    }
    if ((op === "/" || op === "%") && expr.right.kind === "number" && expr.right.value === 0) {
      err("Division by zero", expr.right.line, expr.right.column, "KRY3005");
    }
    return l === "f64" || r === "f64" ? "f64" : "i64";
  }

  private inferCall(expr: Extract<Expr, { kind: "call" }>): ResolvedType {
    const sig = this.functions.get(expr.callee);
    if (!sig) err(`Unknown function '${expr.callee}'`, expr.line, expr.column, "KRY3006");
    if (expr.args.length !== sig.params.length) {
      err(`Function '${expr.callee}' expects ${sig.params.length} argument(s), got ${expr.args.length}`, expr.line, expr.column, "KRY3007");
    }
    if (sig.builtin) return this.inferBuiltin(sig.builtin, expr);

    for (let i = 0; i < expr.args.length; i++) {
      const argType = this.infer(expr.args[i], true); // by-value: string arguments move
      const paramType = sig.params[i].type;
      if (argType !== paramType) {
        err(`Cannot pass ${argType} to parameter '${sig.params[i].name}' of type ${paramType}; use an explicit cast if a conversion is intended`, expr.args[i].line, expr.args[i].column, "KRY3004");
      }
    }
    return sig.returnType;
  }

  private inferBuiltin(name: string, expr: Extract<Expr, { kind: "call" }>): ResolvedType {
    // Built-ins borrow their string arguments: passing a variable to len
    // or sha256 does not move it.
    const argTypes = expr.args.map((a) => this.infer(a, false));
    const mismatch = (expected: string) =>
      err(`Built-in '${name}' expects ${expected}, got ${argTypes.join(", ")}`, expr.line, expr.column, "KRY3004");
    switch (name) {
      case "len":
        if (argTypes[0] !== "string") mismatch("a string argument (byte length)");
        return "i64";
      case "sha256":
        if (argTypes[0] !== "string") mismatch("a string argument");
        return "string";
      case "abs":
        if (!NUMERIC.has(argTypes[0])) mismatch("a numeric argument");
        return argTypes[0];
      case "min": case "max":
        if (!NUMERIC.has(argTypes[0]) || argTypes[0] !== argTypes[1]) {
          mismatch("two arguments of the same numeric type (use i64(...) or f64(...) to convert explicitly)");
        }
        return argTypes[0];
      case "i64":
        if (!NUMERIC.has(argTypes[0])) mismatch("a numeric argument");
        return "i64";
      case "f64":
        if (!NUMERIC.has(argTypes[0])) mismatch("a numeric argument");
        return "f64";
      default:
        return err(`Unknown built-in '${name}'`, expr.line, expr.column, "KRY3006");
    }
  }
}
