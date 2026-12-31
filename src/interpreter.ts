import { Expr, FunctionDecl, Program, ResolvedType, Statement } from "./ast";
import { checkProgram } from "./semantic";
import { KryptonError } from "./token";

/**
 * Tree-walking development interpreter.
 *
 * Values are typed (i64 is carried as a JS bigint so integer arithmetic,
 * truncating division and remainder match the native backends exactly
 * within the documented safe range). Logical operators short-circuit.
 * The interpreter is a development/testing tool; compiled programs use
 * the native backends and do not need a runtime VM.
 */
type Value = bigint | number | string | boolean | undefined;

interface TypedValue {
  type: ResolvedType;
  value: Value;
}

class ReturnSignal {
  constructor(public readonly value: TypedValue) {}
}

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const encoder = new TextEncoder();

function formatValue(tv: TypedValue): string {
  switch (tv.type) {
    case "i64": return (tv.value as bigint).toString();
    case "f64": return String(tv.value as number);
    case "string": return tv.value as string;
    case "bool": return tv.value === true ? "true" : "false";
    default: return "void";
  }
}

function sha256Hex(input: string): string {
  const crypto = require("node:crypto") as {
    createHash(algorithm: string): { update(data: string): { digest(encoding: string): string } };
  };
  return crypto.createHash("sha256").update(input).digest("hex");
}

class Interpreter {
  private functions = new Map<string, FunctionDecl>();
  private scopes: Map<string, TypedValue>[] = [];
  private output: string[] = [];

  constructor(private readonly program: Program) {
    for (const fn of program.functions) this.functions.set(fn.name, fn);
  }

  run(): string[] {
    this.scopes = [new Map()];
    this.execBlock(this.program.statements, false);
    return this.output;
  }

  runTests(): TestResult[] {
    const results: TestResult[] = [];
    for (const fn of this.program.functions) {
      if (!fn.name.startsWith("test_") || fn.params.length !== 0) continue;
      const saved = this.output;
      this.output = [];
      this.scopes = [new Map()];
      try {
        const ret = this.callFunction(fn.name, [], fn.line, fn.column);
        if (fn.name && ret.type === "bool" && ret.value !== true) {
          results.push({ name: fn.name, passed: false, error: "test returned false" });
        } else {
          results.push({ name: fn.name, passed: true });
        }
      } catch (e) {
        const message = e instanceof Error ? e.message.split("\n")[0] : String(e);
        results.push({ name: fn.name, passed: false, error: message });
      } finally {
        this.output = saved;
      }
    }
    return results;
  }

  private lookup(name: string): TypedValue | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const v = this.scopes[i].get(name);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  private assign(name: string, value: TypedValue): void {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].has(name)) { this.scopes[i].set(name, value); return; }
    }
    this.scopes[this.scopes.length - 1].set(name, value);
  }

  private execBlock(stmts: Statement[], newScope: boolean): void {
    if (newScope) this.scopes.push(new Map());
    try {
      for (const stmt of stmts) this.exec(stmt);
    } finally {
      if (newScope) this.scopes.pop();
    }
  }

  private exec(stmt: Statement): void {
    switch (stmt.kind) {
      case "declaration": {
        const v = this.eval(stmt.value);
        this.scopes[this.scopes.length - 1].set(stmt.name, v);
        return;
      }
      case "say": {
        this.output.push(formatValue(this.eval(stmt.value)));
        return;
      }
      case "assignment": {
        if (stmt.operator === "=") {
          this.assign(stmt.name, this.eval(stmt.value));
        } else {
          const current = this.lookup(stmt.name)!;
          const rhs = this.eval(stmt.value);
          const op = stmt.operator[0];
          const result = this.arithmetic(op as "+" | "-" | "*" | "/" | "%", current, rhs, stmt.line, stmt.column);
          this.assign(stmt.name, result);
        }
        return;
      }
      case "expression": {
        this.eval(stmt.value);
        return;
      }
      case "if": {
        if (this.eval(stmt.condition).value === true) this.execBlock(stmt.thenBranch, true);
        else if (stmt.elseBranch) this.execBlock(stmt.elseBranch, true);
        return;
      }
      case "while": {
        while (this.eval(stmt.condition).value === true) this.execBlock(stmt.body, true);
        return;
      }
      case "return": {
        throw new ReturnSignal(stmt.value ? this.eval(stmt.value) : { type: "void", value: undefined });
      }
      case "block": {
        this.execBlock(stmt.statements, true);
        return;
      }
    }
  }

  private arithmetic(op: "+" | "-" | "*" | "/" | "%", l: TypedValue, r: TypedValue, line: number, column: number): TypedValue {
    if ((op === "/" || op === "%")) {
      const isZero = r.type === "i64" ? r.value === 0n : r.value === 0;
      if (isZero) throw new KryptonError("Division by zero", line, column, "KRY5001");
    }
    if (l.type === "f64" || r.type === "f64") {
      const a = toNumber(l), b = toNumber(r);
      switch (op) {
        case "+": return { type: "f64", value: a + b };
        case "-": return { type: "f64", value: a - b };
        case "*": return { type: "f64", value: a * b };
        case "/": return { type: "f64", value: a / b };
        default: throw new KryptonError("Operator '%' requires i64 operands", line, column, "KRY5003");
      }
    }
    const a = l.value as bigint, b = r.value as bigint;
    switch (op) {
      case "+": return { type: "i64", value: a + b };
      case "-": return { type: "i64", value: a - b };
      case "*": return { type: "i64", value: a * b };
      case "/": return { type: "i64", value: a / b }; // bigint division truncates toward zero
      default: return { type: "i64", value: a % b };
    }
  }

  private eval(expr: Expr): TypedValue {
    switch (expr.kind) {
      case "number":
        return expr.isFloat
          ? { type: "f64", value: expr.value }
          : { type: "i64", value: BigInt(expr.raw) };
      case "string": return { type: "string", value: expr.value };
      case "bool": return { type: "bool", value: expr.value };
      case "variable": {
        const v = this.lookup(expr.name);
        if (!v) throw new KryptonError(`Unknown variable '${expr.name}'`, expr.line, expr.column, "KRY3001");
        return v;
      }
      case "unary": {
        const v = this.eval(expr.operand);
        if (expr.operator === "!") return { type: "bool", value: v.value !== true };
        return v.type === "i64"
          ? { type: "i64", value: -(v.value as bigint) }
          : { type: "f64", value: -(v.value as number) };
      }
      case "binary": return this.evalBinary(expr);
      case "call": return this.evalCall(expr);
    }
  }

  private evalBinary(expr: Extract<Expr, { kind: "binary" }>): TypedValue {
    const op = expr.operator;
    if (op === "&&") {
      const l = this.eval(expr.left);
      if (l.value !== true) return { type: "bool", value: false };
      return { type: "bool", value: this.eval(expr.right).value === true };
    }
    if (op === "||") {
      const l = this.eval(expr.left);
      if (l.value === true) return { type: "bool", value: true };
      return { type: "bool", value: this.eval(expr.right).value === true };
    }
    const l = this.eval(expr.left);
    const r = this.eval(expr.right);
    if (op === "==" || op === "!=") {
      let equal: boolean;
      if (l.type === "i64" && r.type === "i64") equal = l.value === r.value;
      else if (l.type === "f64" || r.type === "f64") equal = toNumber(l) === toNumber(r);
      else equal = l.value === r.value;
      return { type: "bool", value: op === "==" ? equal : !equal };
    }
    if (op === "<" || op === "<=" || op === ">" || op === ">=") {
      let cmp: number;
      if (l.type === "i64" && r.type === "i64") {
        const a = l.value as bigint, b = r.value as bigint;
        cmp = a < b ? -1 : a > b ? 1 : 0;
      } else {
        const a = toNumber(l), b = toNumber(r);
        cmp = a < b ? -1 : a > b ? 1 : 0;
      }
      const value = op === "<" ? cmp < 0 : op === "<=" ? cmp <= 0 : op === ">" ? cmp > 0 : cmp >= 0;
      return { type: "bool", value };
    }
    return this.arithmetic(op as "+" | "-" | "*" | "/" | "%", l, r, expr.line, expr.column);
  }

  private evalCall(expr: Extract<Expr, { kind: "call" }>): TypedValue {
    const args = expr.args.map((a) => this.eval(a));
    const builtin = this.evalBuiltin(expr.callee, args, expr.line, expr.column);
    if (builtin) return builtin;
    if (!this.functions.has(expr.callee)) {
      throw new KryptonError(`Unknown function '${expr.callee}'`, expr.line, expr.column, "KRY3006");
    }
    return this.callFunction(expr.callee, args, expr.line, expr.column);
  }

  private callFunction(name: string, args: TypedValue[], line: number, column: number): TypedValue {
    const fn = this.functions.get(name);
    if (!fn) throw new KryptonError(`Unknown function '${name}'`, line, column, "KRY3006");
    const frame = new Map<string, TypedValue>();
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i];
      frame.set(p.name, { type: args[i].type, value: args[i].value });
    }
    this.scopes.push(frame);
    try {
      this.execBlock(fn.body, false);
    } catch (e) {
      if (e instanceof ReturnSignal) return e.value;
      throw e;
    } finally {
      this.scopes.pop();
    }
    if ((fn.returnType.name as ResolvedType) === "void") return { type: "void", value: undefined };
    throw new KryptonError(`Function '${name}' finished without returning a value`, fn.line, fn.column, "KRY5003");
  }

  private evalBuiltin(name: string, args: TypedValue[], line: number, column: number): TypedValue | undefined {
    switch (name) {
      case "len":
        return { type: "i64", value: BigInt(encoder.encode(args[0].value as string).length) };
      case "sha256":
        return { type: "string", value: sha256Hex(args[0].value as string) };
      case "abs":
        return args[0].type === "i64"
          ? { type: "i64", value: (args[0].value as bigint) < 0n ? -(args[0].value as bigint) : args[0].value }
          : { type: "f64", value: Math.abs(args[0].value as number) };
      case "min": case "max": {
        const pickFirst = args[0].type === "i64"
          ? (name === "min" ? (args[0].value as bigint) <= (args[1].value as bigint) : (args[0].value as bigint) >= (args[1].value as bigint))
          : (name === "min" ? (args[0].value as number) <= (args[1].value as number) : (args[0].value as number) >= (args[1].value as number));
        return pickFirst ? args[0] : args[1];
      }
      case "i64": {
        if (args[0].type === "i64") return args[0];
        const v = args[0].value as number;
        if (!Number.isFinite(v)) throw new KryptonError("Cannot cast a non-finite f64 value to i64", line, column, "KRY5004");
        return { type: "i64", value: BigInt(Math.trunc(v)) };
      }
      case "f64":
        return args[0].type === "f64" ? args[0] : { type: "f64", value: Number(args[0].value as bigint) };
      default:
        return undefined;
    }
  }
}

function toNumber(tv: TypedValue): number {
  return tv.type === "i64" ? Number(tv.value as bigint) : (tv.value as number);
}

export function interpret(program: Program): string[] {
  try {
    checkProgram(program);
    return new Interpreter(program).run();
  } catch (e) {
    if (e instanceof RangeError) throw new KryptonError("Recursion limit exceeded in the interpreter", 1, 1, "KRY5002");
    throw e;
  }
}

export function runTests(program: Program): TestResult[] {
  try {
    checkProgram(program);
    return new Interpreter(program).runTests();
  } catch (e) {
    if (e instanceof RangeError) throw new KryptonError("Recursion limit exceeded in the interpreter", 1, 1, "KRY5002");
    throw e;
  }
}
