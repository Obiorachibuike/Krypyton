import {
  Expr, FunctionDecl, Program, ResolvedType, Statement, TypeRef,
} from "./ast";
import { KryptonError } from "./token";

/**
 * Static checker for Krypton v0.3.
 *
 * Responsibilities: scoped name resolution, concrete typing
 * (including struct/enum types and references), function signatures,
 * return checking, runtime-profile restrictions, and the ownership /
 * borrowing analysis.
 *
 * Ownership & borrowing model (see OWNERSHIP-AND-BORROWING.md):
 *  - Copy types: i64, f64, bool, unit enums, shared references, and
 *    structs whose fields are all Copy.
 *  - Move-only: string, structs with a move-only field, &mut refs.
 *    Moving a value invalidates the source (KRY4001/KRY4008).
 *  - `&x` creates a shared borrow, `&mut x` an exclusive borrow.
 *    While borrowed: no mutation/moves of the owner, no conflicting
 *    borrows, no reads through the owner while exclusively borrowed.
 *    Shared references cannot be written through; &mut references
 *    are move-only themselves.
 *  - Borrow lifetimes are flow-sensitive within a function: a borrow
 *    ends at the last use of the borrowing variable (computed by a
 *    pre-pass over statement sequence numbers), at the latest when
 *    the borrowing variable goes out of scope.
 *  - Returning a reference is only allowed to a reference parameter
 *    (or a call returning one); returning a borrow of a local is
 *    KRY4010 (dangling reference).
 *  - Branch/loop merges are conservative (moved/borrowed on any path
 *    counts after the construct).
 */
export interface CheckResult {
  warnings: string[];
}

export interface CheckOptions {
  runtimeProfile?: "minimal" | "standard";
}

interface FnSig {
  name: string;
  params: { name: string; type: ResolvedType }[];
  returnType: ResolvedType;
  builtin?: string;
  line: number;
  column: number;
}

interface BorrowRecord {
  root: Symbol | null;
  kind: "shared" | "mut";
  borrowerSym: Symbol | null;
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
  borrowing: BorrowRecord[];
}

interface InferResult {
  type: ResolvedType;
  borrows: BorrowRecord[];
}

export const BUILTIN_NAMES: readonly string[] = ["len", "chars", "slice", "sha256", "abs", "min", "max", "i64", "f64", "send", "recv", "join", "dup"];

// ---- type helpers (shared with the backends) ----

export function refInfo(t: ResolvedType): { mutable: boolean; inner: ResolvedType } | null {
  if (t.startsWith("&mut ")) return { mutable: true, inner: t.slice(5) };
  if (t.startsWith("&")) return { mutable: false, inner: t.slice(1) };
  return null;
}

export function underlyingType(t: ResolvedType): ResolvedType {
  let cur = t;
  for (;;) {
    const r = refInfo(cur);
    if (!r) return cur;
    cur = r.inner;
  }
}

/** Element type of a resolved array type `arr:<elem>:<len>` (elem may itself contain `:`). */
export function arrayElemType(t: ResolvedType): ResolvedType {
  const rest = t.slice(4);
  return rest.slice(0, rest.lastIndexOf(":"));
}

/** Fixed length of a resolved array type `arr:<elem>:<len>`. */
export function arrayLenOf(t: ResolvedType): number {
  const rest = t.slice(4);
  return Number(rest.slice(rest.lastIndexOf(":") + 1));
}

export function isArrayType(t: ResolvedType): boolean {
  return underlyingType(t).startsWith("arr:");
}

export function isReferenceType(t: ResolvedType): boolean {
  return refInfo(t) !== null;
}

export function isMutableRefType(t: ResolvedType): boolean {
  return t.startsWith("&mut ");
}

export function isStructType(t: ResolvedType): boolean {
  return underlyingType(t).startsWith("struct:");
}

export function isEnumType(t: ResolvedType): boolean {
  return underlyingType(t).startsWith("enum:");
}

export function namedTypeName(t: ResolvedType): string {
  const u = underlyingType(t);
  return u.startsWith("struct:") ? u.slice(7) : u.startsWith("enum:") ? u.slice(5) : u;
}

export function typeDisplay(t: ResolvedType): string {
  const r = refInfo(t);
  if (r) return (r.mutable ? "&mut " : "&") + typeDisplay(r.inner);
  if (t.startsWith("struct:")) return t.slice(7);
  if (t.startsWith("enum:")) return t.slice(5);
  if (t.startsWith("chan:")) return `chan<${t.slice(5)}>`;
  if (t.startsWith("arr:")) return `[${typeDisplay(arrayElemType(t))}; ${arrayLenOf(t)}]`;
  return t;
}

const PRIMITIVES: ReadonlySet<string> = new Set(["i64", "f64", "string", "bool", "void"]);

function isNumeric(t: ResolvedType): boolean {
  return t === "i64" || t === "f64";
}

function err(message: string, line: number, column: number, code: string): never {
  throw new KryptonError(message, line, column, code);
}

export function checkProgram(program: Program, options?: CheckOptions): void {
  checkProgramDetailed(program, options);
}

export function checkProgramDetailed(program: Program, options?: CheckOptions): CheckResult {
  return new Checker(program, options?.runtimeProfile ?? "standard").run();
}

interface StructInfo {
  name: string;
  decl: Program["structs"][number];
  fields: { name: string; type: ResolvedType; line: number; column: number }[];
}

interface EnumInfo {
  name: string;
  decl: Program["enums"][number];
  variants: string[];
}

class Checker {
  private functions = new Map<string, FnSig>();
  private structs = new Map<string, StructInfo>();
  private enums = new Map<string, EnumInfo>();
  private scopes: Map<string, Symbol>[] = [];
  private warnings: string[] = [];
  private currentReturn: ResolvedType | null = null;
  private borrows: BorrowRecord[] = [];
  private seqOf = new Map<Statement, number>();
  private lastUseByName = new Map<string, number>();
  private currentSeq = 0;

  constructor(private readonly program: Program, private readonly profile: "minimal" | "standard") {}

  run(): CheckResult {
    if (this.program.imports.length > 0) {
      const imp = this.program.imports[0];
      err(`Import "${imp.path}" must be resolved by the file loader before checking (use the CLI or loadProgramFromFile)`, imp.line, imp.column, "KRY2005");
    }
    this.registerBuiltins();
    for (const e of this.program.enums) this.registerEnum(e);
    this.registerStructs();
    for (const fn of this.program.functions) this.registerFunction(fn);

    this.computeSeqAndUses(this.program.statements);
    this.scopes = [new Map()];
    this.currentReturn = null;
    this.checkStatements(this.program.statements);
    this.popScope();

    for (const fn of this.program.functions) this.checkFunction(fn);

    return { warnings: [...new Set(this.warnings)] };
  }

  // ---- registration ----

  private registerBuiltins(): void {
    const b = (name: string, params: ResolvedType[], ret: ResolvedType) =>
      this.functions.set(name, { name, params: params.map((t, i) => ({ name: `arg${i}`, type: t })), returnType: ret, builtin: name, line: 1, column: 1 });
    b("len", ["string"], "i64");
    b("chars", ["string"], "i64");
    // slice has 2- and 3-argument forms; inferCall/inferBuiltin validate both.
    b("slice", ["string", "i64"], "string");
    b("sha256", ["string"], "string");
    b("abs", ["i64"], "i64");
    b("min", ["i64", "i64"], "i64");
    b("max", ["i64", "i64"], "i64");
    b("i64", ["i64"], "i64");
    b("f64", ["f64"], "f64");
    // Concurrency built-ins. Parameter types here only fix arity;
    // inferBuiltin checks the channel element types precisely.
    b("send", ["chan:i64", "i64"], "void");
    b("recv", ["chan:i64"], "i64");
    b("join", ["task"], "void");
    b("dup", ["chan:i64"], "chan:i64");
  }

  private registerEnum(decl: Program["enums"][number]): void {
    if (decl.name === "task") err(`Type name 'task' is reserved for spawned-task handles`, decl.line, decl.column, "KRY3017");
    if (this.enums.has(decl.name) || this.structs.has(decl.name)) {
      err(`Type '${decl.name}' is already declared`, decl.line, decl.column, "KRY3017");
    }
    if (decl.variants.length === 0) err(`Enum '${decl.name}' must declare at least one variant`, decl.line, decl.column, "KRY3028");
    const seen = new Set<string>();
    for (const v of decl.variants) {
      if (seen.has(v.name)) err(`Duplicate variant '${v.name}' in enum '${decl.name}'`, v.line, v.column, "KRY3003");
      seen.add(v.name);
    }
    this.enums.set(decl.name, { name: decl.name, decl, variants: decl.variants.map((v) => v.name) });
  }

  private registerStructs(): void {
    // Pass 1: names, so fields may reference any declared type.
    for (const decl of this.program.structs) {
      if (decl.name === "task") err(`Type name 'task' is reserved for spawned-task handles`, decl.line, decl.column, "KRY3017");
      if (this.structs.has(decl.name) || this.enums.has(decl.name)) {
        err(`Type '${decl.name}' is already declared`, decl.line, decl.column, "KRY3017");
      }
      this.structs.set(decl.name, { name: decl.name, decl, fields: [] });
    }
    // Pass 2: resolve field types.
    for (const decl of this.program.structs) {
      const info = this.structs.get(decl.name)!;
      const seen = new Set<string>();
      for (const f of decl.fields) {
        if (seen.has(f.name)) err(`Duplicate field '${f.name}' in struct '${decl.name}'`, f.line, f.column, "KRY3003");
        seen.add(f.name);
        if (isReferenceType(f.type.name) || f.type.name.startsWith("&")) {
          err(`Struct field '${f.name}' cannot have a reference type in v0.3 (reference fields are a later milestone)`, f.line, f.column, "KRY4012");
        }
        const t = this.resolveType(f.type, "field");
        if (t === "void") err(`Struct field '${f.name}' cannot have type void`, f.line, f.column, "KRY3004");
        info.fields.push({ name: f.name, type: t, line: f.line, column: f.column });
      }
      if (info.fields.length === 0) err(`Struct '${decl.name}' must declare at least one field`, decl.line, decl.column, "KRY3003");
    }
    // Reject by-value recursive structs (infinite size).
    const state = new Map<string, "visiting" | "done">();
    const structsIn = (t: ResolvedType): string[] => {
      const u = underlyingType(t);
      if (u.startsWith("struct:")) return [u.slice(7)];
      if (u.startsWith("arr:")) return structsIn(arrayElemType(u));
      return [];
    };
    const visit = (name: string): void => {
      state.set(name, "visiting");
      for (const f of this.structs.get(name)!.fields) {
        for (const inner of structsIn(f.type)) {
          if (state.get(inner) === "visiting") {
            const decl = this.structs.get(name)!.decl;
            err(`Struct '${name}' recursively contains itself by value`, decl.line, decl.column, "KRY3020");
          }
          if (!state.has(inner)) visit(inner);
        }
      }
      state.set(name, "done");
    };
    for (const name of this.structs.keys()) if (!state.has(name)) visit(name);
  }

  private resolveType(ref: TypeRef, context: "let" | "param" | "return" | "field"): ResolvedType {
    const r = refInfo(ref.name);
    const mutable = r?.mutable ?? false;
    const base = r ? r.inner : ref.name;
    if (base === "number") {
      if (r) err("Type 'number' cannot be used as a reference type; use &i64 or &f64", ref.line, ref.column, "KRY3004");
      if (context !== "let") err(`Type 'number' is ambiguous for a ${context}; use 'i64' or 'f64' explicitly`, ref.line, ref.column, "KRY3004");
      return "number";
    }
    let resolvedBase: ResolvedType;
    const arrMatch = /^\[(.+);\s*(\d+)\]$/.exec(base);
    const chanMatch = /^chan<(.+)>$/.exec(base);
    if (arrMatch) {
      const len = Number(arrMatch[2]);
      if (!Number.isSafeInteger(len) || len > 1000000) {
        err(`Array length '${arrMatch[2]}' is out of range (maximum 1000000)`, ref.line, ref.column, "KRY3031");
      }
      if (len < 1) {
        err(`Array length must be at least 1, got ${len}`, ref.line, ref.column, "KRY3031");
      }
      const elem = this.resolveType({ name: arrMatch[1].trim(), line: ref.line, column: ref.column }, context);
      if (elem === "void") {
        err(`Array element type cannot be void`, ref.line, ref.column, "KRY3031");
      }
      resolvedBase = `arr:${elem}:${len}`;
    } else if (chanMatch) {
      const elem = chanMatch[1];
      if (elem !== "i64" && elem !== "f64" && elem !== "bool") {
        err(`Channel element type must be i64, f64 or bool in v0.3, got '${elem}'`, ref.line, ref.column, "KRY3029");
      }
      resolvedBase = `chan:${elem}`;
    } else if (base === "task") {
      resolvedBase = "task";
    } else if (PRIMITIVES.has(base)) resolvedBase = base;
    else if (this.structs.has(base)) resolvedBase = `struct:${base}`;
    else if (this.enums.has(base)) resolvedBase = `enum:${base}`;
    else err(`Unknown type '${base}'`, ref.line, ref.column, "KRY3004");
    if (r && resolvedBase === "void") err("Cannot create a reference to void", ref.line, ref.column, "KRY3004");
    return r ? `${mutable ? "&mut " : "&"}${resolvedBase}` : resolvedBase;
  }

  private registerFunction(fn: FunctionDecl): void {
    if (fn.name === "main") err("Function name 'main' is reserved for the program entry point", fn.line, fn.column, "KRY3017");
    if (this.structs.has(fn.name) || this.enums.has(fn.name)) {
      err(`Function name '${fn.name}' conflicts with a type of the same name`, fn.line, fn.column, "KRY3017");
    }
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
      if (this.structs.has(p.name) || this.enums.has(p.name)) err(`Parameter name '${p.name}' conflicts with a type of the same name`, p.line, p.column, "KRY3003");
      return { name: p.name, type: this.resolveType(p.type, "param") };
    });
    this.functions.set(fn.name, {
      name: fn.name, params,
      returnType: this.resolveType(fn.returnType, "return"),
      line: fn.line, column: fn.column,
    });
  }

  private isCopyType(t: ResolvedType, seen = new Set<string>()): boolean {
    if (t === "i64" || t === "f64" || t === "bool") return true;
    if (t.startsWith("enum:")) return true;
    if (t.startsWith("&mut ")) return false;
    if (t.startsWith("&")) return true;
    if (t.startsWith("arr:")) return this.isCopyType(arrayElemType(t), seen);
    if (t.startsWith("struct:")) {
      const name = t.slice(7);
      if (seen.has(name)) return false;
      seen.add(name);
      const info = this.structs.get(name);
      if (!info) return false;
      return info.fields.every((f) => this.isCopyType(f.type, seen));
    }
    return false;
  }

  private checkFunction(fn: FunctionDecl): void {
    const sig = this.functions.get(fn.name)!;
    this.computeSeqAndUses(fn.body);
    this.borrows = [];
    this.scopes = [new Map()];
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i];
      const pType = sig.params[i].type;
      const sym: Symbol = {
        name: p.name, type: pType, mutable: true, kind: "parameter",
        moved: false, used: false, line: p.line, column: p.column, borrowing: [],
      };
      const r = refInfo(pType);
      if (r) {
        const rec: BorrowRecord = { root: null, kind: r.mutable ? "mut" : "shared", borrowerSym: sym, line: p.line, column: p.column };
        sym.borrowing.push(rec);
        this.borrows.push(rec);
      }
      this.scopes[0].set(p.name, sym);
    }
    this.currentReturn = sig.returnType;
    this.checkStatements(fn.body);
    this.popScope();
    this.currentReturn = null;
    this.borrows = [];
    if (sig.returnType !== "void" && !this.blockDefinitelyReturns(fn.body)) {
      err(`Function '${fn.name}' must return a value of type ${typeDisplay(sig.returnType)} on every path`, fn.line, fn.column, "KRY3012");
    }
  }

  private stmtDefinitelyReturns(stmt: Statement): boolean {
    if (stmt.kind === "return") return stmt.value !== undefined;
    if (stmt.kind === "block") return stmt.statements.some((s) => this.stmtDefinitelyReturns(s));
    if (stmt.kind === "if" && stmt.elseBranch) {
      return stmt.thenBranch.some((s) => this.stmtDefinitelyReturns(s))
        && stmt.elseBranch.some((s) => this.stmtDefinitelyReturns(s));
    }
    if (stmt.kind === "match") {
      const hasWildcard = stmt.arms.some((a) => a.pattern === null);
      const covered = new Set(stmt.arms.filter((a) => a.pattern).map((a) => a.pattern!.variant));
      const enumName = stmt.arms.find((a) => a.pattern)?.pattern?.enumName;
      const exhaustive = hasWildcard || (enumName !== undefined && covered.size === (this.enums.get(enumName)?.variants.length ?? -1));
      return exhaustive && stmt.arms.length > 0 && stmt.arms.every((a) => a.body.some((s) => this.stmtDefinitelyReturns(s)));
    }
    return false;
  }

  private blockDefinitelyReturns(stmts: Statement[]): boolean {
    return stmts.some((s) => this.stmtDefinitelyReturns(s));
  }

  // ---- statement sequencing / last-use pre-pass ----

  private computeSeqAndUses(stmts: Statement[]): void {
    this.seqOf = new Map();
    this.lastUseByName = new Map();
    let counter = 0;
    const recordUse = (name: string, seq: number) => {
      const prev = this.lastUseByName.get(name);
      if (prev === undefined || seq > prev) this.lastUseByName.set(name, seq);
    };
    const walkExpr = (expr: Expr, seq: number): void => {
      switch (expr.kind) {
        case "variable": recordUse(expr.name, seq); return;
        case "field": walkExpr(expr.object, seq); return;
        case "unary": walkExpr(expr.operand, seq); return;
        case "reference": walkExpr(expr.operand, seq); return;
        case "binary": walkExpr(expr.left, seq); walkExpr(expr.right, seq); return;
        case "call": for (const a of expr.args) walkExpr(a, seq); return;
        case "spawn": for (const a of expr.args) walkExpr(a, seq); return;
        case "index": walkExpr(expr.object, seq); walkExpr(expr.index, seq); return;
        case "arrayLiteral": for (const e of expr.elements) walkExpr(e, seq); return;
        case "structLiteral": for (const f of expr.fields) walkExpr(f.value, seq); return;
        default: return;
      }
    };
    const walkStmts = (list: Statement[]): void => {
      for (const s of list) {
        const seq = counter++;
        this.seqOf.set(s, seq);
        switch (s.kind) {
          case "declaration": walkExpr(s.value, seq); break;
          case "say": walkExpr(s.value, seq); break;
          case "assignment": walkExpr(s.target, seq); walkExpr(s.value, seq); break;
          case "expression": walkExpr(s.value, seq); break;
          case "if": walkExpr(s.condition, seq); walkStmts(s.thenBranch); if (s.elseBranch) walkStmts(s.elseBranch); break;
          case "while": walkExpr(s.condition, seq); walkStmts(s.body); break;
          case "return": if (s.value) walkExpr(s.value, seq); break;
          case "match": walkExpr(s.subject, seq); for (const a of s.arms) walkStmts(a.body); break;
          case "block": walkStmts(s.statements); break;
        }
      }
    };
    walkStmts(stmts);
    this.currentSeq = 0;
  }

  // ---- scopes & borrows ----

  private pushScope(): void { this.scopes.push(new Map()); }

  private popScope(): void {
    const scope = this.scopes.pop()!;
    for (const sym of scope.values()) {
      for (const rec of [...sym.borrowing]) this.releaseRecord(rec);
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

  private releaseRecord(rec: BorrowRecord): void {
    const idx = this.borrows.indexOf(rec);
    if (idx >= 0) this.borrows.splice(idx, 1);
    if (rec.borrowerSym) {
      const bi = rec.borrowerSym.borrowing.indexOf(rec);
      if (bi >= 0) rec.borrowerSym.borrowing.splice(bi, 1);
    }
  }

  private releaseExpired(): void {
    for (const rec of [...this.borrows]) {
      if (!rec.borrowerSym) continue;
      const last = this.lastUseByName.get(rec.borrowerSym.name);
      if (last === undefined || last < this.currentSeq) this.releaseRecord(rec);
    }
  }

  private releaseTemps(): void {
    for (const rec of [...this.borrows]) {
      if (rec.borrowerSym === null) this.releaseRecord(rec);
    }
  }

  private attachBorrows(records: BorrowRecord[], sym: Symbol): void {
    for (const rec of records) {
      if (rec.borrowerSym && rec.borrowerSym !== sym) {
        const bi = rec.borrowerSym.borrowing.indexOf(rec);
        if (bi >= 0) rec.borrowerSym.borrowing.splice(bi, 1);
      }
      rec.borrowerSym = sym;
      if (!this.borrows.includes(rec)) this.borrows.push(rec);
      if (!sym.borrowing.includes(rec)) sym.borrowing.push(rec);
    }
  }

  private activeBorrowsOn(root: Symbol): BorrowRecord[] {
    return this.borrows.filter((r) => r.root === root);
  }

  private ensureCanBorrowShared(root: Symbol, line: number, column: number): void {
    if (this.activeBorrowsOn(root).some((r) => r.kind === "mut")) {
      err(`Cannot create a shared borrow of '${root.name}' because it is mutably borrowed`, line, column, "KRY4002");
    }
  }

  private ensureCanBorrowMut(root: Symbol, line: number, column: number): void {
    if (this.activeBorrowsOn(root).length > 0) {
      err(`Cannot create a mutable borrow of '${root.name}' because it is already borrowed`, line, column, "KRY4003");
    }
  }

  private ensureCanMove(sym: Symbol, line: number, column: number): void {
    if (this.activeBorrowsOn(sym).length > 0) {
      err(`Cannot move '${sym.name}' because it is borrowed`, line, column, "KRY4004");
    }
  }

  private ensureCanAssign(sym: Symbol, line: number, column: number): void {
    if (this.activeBorrowsOn(sym).length > 0) {
      err(`Cannot assign to '${sym.name}' because it is borrowed`, line, column, "KRY4005");
    }
  }

  private ensureCanRead(sym: Symbol, line: number, column: number): void {
    if (this.activeBorrowsOn(sym).some((r) => r.kind === "mut")) {
      err(`Cannot use '${sym.name}' because it is mutably borrowed`, line, column, "KRY4006");
    }
  }

  // ---- statements ----

  private checkStatements(stmts: Statement[]): void {
    for (const stmt of stmts) {
      this.checkStatement(stmt);
      this.releaseTemps();
    }
  }

  private checkBlock(stmts: Statement[]): void {
    this.pushScope();
    this.checkStatements(stmts);
    this.popScope();
  }

  private checkStatement(stmt: Statement): void {
    const seq = this.seqOf.get(stmt);
    if (seq !== undefined) {
      this.currentSeq = seq;
      this.releaseExpired();
    }
    switch (stmt.kind) {
      case "declaration": {
        const scope = this.scopes[this.scopes.length - 1];
        if (scope.has(stmt.name)) err(`Variable '${stmt.name}' is already declared in this scope`, stmt.line, stmt.column, "KRY3003");
        if (this.functions.has(stmt.name)) err(`Variable '${stmt.name}' conflicts with a function of the same name`, stmt.line, stmt.column, "KRY3003");
        if (this.structs.has(stmt.name) || this.enums.has(stmt.name)) err(`Variable '${stmt.name}' conflicts with a type of the same name; type names cannot be shadowed by variables`, stmt.line, stmt.column, "KRY3003");
        const result = this.inferFull(stmt.value, true);
        if (result.type === "void") err("Cannot use a void value as a variable initializer", stmt.value.line, stmt.value.column, "KRY3014");
        let concrete: ResolvedType = result.type;
        if (stmt.declaredType) {
          const declared = this.resolveType(stmt.declaredType, "let");
          if (declared === "number") {
            if (!isNumeric(result.type)) err(`Cannot assign ${typeDisplay(result.type)} to number`, stmt.line, stmt.column, "KRY3004");
          } else {
            concrete = declared;
            if (concrete === "void") err("A variable cannot have type void", stmt.declaredType.line, stmt.declaredType.column, "KRY3004");
            if (concrete !== result.type) err(`Cannot assign ${typeDisplay(result.type)} to ${typeDisplay(concrete)}`, stmt.line, stmt.column, "KRY3004");
          }
        }
        const sym: Symbol = {
          name: stmt.name, type: concrete, mutable: stmt.mutable, kind: "variable",
          moved: false, used: false, line: stmt.line, column: stmt.column, borrowing: [],
        };
        scope.set(stmt.name, sym);
        if (isReferenceType(concrete)) this.attachBorrows(result.borrows, sym);
        return;
      }
      case "say": {
        const t = this.infer(stmt.value, false);
        if (t === "void") err("Cannot say a void value", stmt.value.line, stmt.value.column, "KRY3014");
        if (!isNumeric(t) && t !== "string" && t !== "bool" && !t.startsWith("enum:")) {
          err(`Cannot say a value of type ${typeDisplay(t)} (dereference references with * and give structs a field to print)`, stmt.value.line, stmt.value.column, "KRY3024");
        }
        return;
      }
      case "assignment": {
        this.checkAssignment(stmt);
        return;
      }
      case "expression": {
        this.infer(stmt.value, false);
        return;
      }
      case "if": {
        const cond = this.infer(stmt.condition, false);
        if (cond !== "bool") err(`If condition must be bool, got ${typeDisplay(cond)}`, stmt.condition.line, stmt.condition.column, "KRY3019");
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
        if (cond !== "bool") err(`While condition must be bool, got ${typeDisplay(cond)}`, stmt.condition.line, stmt.condition.column, "KRY3019");
        const before = this.snapshotMoved();
        this.checkBlock(stmt.body);
        const afterFirst = this.snapshotMoved();
        this.restoreMoved(afterFirst);
        this.checkBlock(stmt.body);
        const afterSecond = this.snapshotMoved();
        for (const sym of before.keys()) {
          sym.moved = (before.get(sym) ?? false) || (afterFirst.get(sym) ?? false) || (afterSecond.get(sym) ?? false);
        }
        return;
      }
      case "match": {
        this.checkMatch(stmt);
        return;
      }
      case "return": {
        if (this.currentReturn === null) err("Return statement outside a function", stmt.line, stmt.column, "KRY3008");
        if (stmt.value) {
          if (this.currentReturn === "void") err("Cannot return a value from a void function", stmt.line, stmt.column, "KRY3008");
          const result = this.inferFull(stmt.value, true);
          if (result.type !== this.currentReturn) {
            err(`Cannot return ${typeDisplay(result.type)} from a function declared to return ${typeDisplay(this.currentReturn)}`, stmt.line, stmt.column, "KRY3008");
          }
          if (isReferenceType(this.currentReturn)) this.checkReturnRefProvenance(stmt.value);
        } else if (this.currentReturn !== "void") {
          err(`Missing return value of type ${typeDisplay(this.currentReturn)}`, stmt.line, stmt.column, "KRY3008");
        }
        return;
      }
      case "block": {
        this.checkBlock(stmt.statements);
        return;
      }
    }
  }

  private checkReturnRefProvenance(expr: Expr): void {
    const isRefParamVar = (e: Expr): boolean => {
      if (e.kind === "variable") {
        const sym = this.lookup(e.name);
        return sym !== undefined && sym.kind === "parameter" && isReferenceType(sym.type);
      }
      return false;
    };
    let ok = false;
    if (isRefParamVar(expr)) ok = true;
    else if (expr.kind === "reference" && expr.operand.kind === "unary" && expr.operand.operator === "*") {
      ok = isRefParamVar(expr.operand.operand);
    } else if (expr.kind === "call") ok = true;
    if (!ok) {
      err("Cannot return this reference: it may point to a local value (dangling reference). Returning a reference parameter (or a call that returns one) is allowed", expr.line, expr.column, "KRY4010");
    }
  }

  private checkMatch(stmt: Extract<Statement, { kind: "match" }>): void {
    const subjectType = this.infer(stmt.subject, false);
    if (!subjectType.startsWith("enum:")) {
      err(`Match subject must be an enum value, got ${typeDisplay(subjectType)}`, stmt.subject.line, stmt.subject.column, "KRY3026");
    }
    const enumName = subjectType.slice(5);
    const info = this.enums.get(enumName)!;
    const seen = new Set<string>();
    let wildcard = false;
    const before = this.snapshotMoved();
    const merged = new Map<Symbol, boolean>();
    for (const sym of before.keys()) merged.set(sym, before.get(sym) ?? false);
    for (const arm of stmt.arms) {
      if (arm.pattern === null) {
        if (wildcard) err("Duplicate wildcard arm in match", arm.line, arm.column, "KRY3027");
        wildcard = true;
      } else {
        if (arm.pattern.enumName !== enumName) {
          err(`Match pattern ${arm.pattern.enumName}.${arm.pattern.variant} does not belong to enum ${enumName}`, arm.line, arm.column, "KRY3025");
        }
        if (!info.variants.includes(arm.pattern.variant)) {
          err(`Unknown variant '${arm.pattern.variant}' of enum ${enumName}`, arm.line, arm.column, "KRY3025");
        }
        if (seen.has(arm.pattern.variant)) err(`Duplicate match arm for variant '${arm.pattern.variant}'`, arm.line, arm.column, "KRY3027");
        seen.add(arm.pattern.variant);
      }
      this.restoreMoved(before);
      this.checkBlock(arm.body);
      const afterArm = this.snapshotMoved();
      for (const sym of before.keys()) {
        merged.set(sym, (merged.get(sym) ?? false) || (afterArm.get(sym) ?? false));
      }
    }
    for (const [sym, moved] of merged) sym.moved = moved;
    if (!wildcard && seen.size !== info.variants.length) {
      const missing = info.variants.filter((v) => !seen.has(v));
      err(`Non-exhaustive match on ${enumName}: missing variant(s) ${missing.join(", ")} (or add a '_' wildcard arm)`, stmt.line, stmt.column, "KRY3028");
    }
  }

  // ---- places (assignment targets, borrow operands) ----

  private placeInfo(expr: Expr, unknownCode: string): { type: ResolvedType; rootSym?: Symbol; access: "owned" | "shared" | "mut" } {
    switch (expr.kind) {
      case "variable": {
        const sym = this.lookup(expr.name);
        if (!sym) err(`Unknown variable '${expr.name}'`, expr.line, expr.column, unknownCode);
        sym.used = true;
        if (isReferenceType(sym.type)) {
          if (sym.moved) err(`Use of moved mutable reference '${expr.name}'`, expr.line, expr.column, "KRY4008");
          const rec = sym.borrowing[0];
          return { type: sym.type, rootSym: rec?.root ?? undefined, access: isMutableRefType(sym.type) ? "mut" : "shared" };
        }
        return { type: sym.type, rootSym: sym, access: "owned" };
      }
      case "field": {
        const parent = this.placeInfo(expr.object, unknownCode);
        const under = underlyingType(parent.type);
        if (!under.startsWith("struct:")) {
          err(`Field access on a value of type ${typeDisplay(parent.type)}, which is not a struct`, expr.line, expr.column, "KRY3002");
        }
        const info = this.structs.get(under.slice(7))!;
        const field = info.fields.find((f) => f.name === expr.name);
        if (!field) err(`Struct ${info.name} has no field '${expr.name}'`, expr.line, expr.column, "KRY3022");
        return { type: field.type, rootSym: parent.rootSym, access: parent.access };
      }
      case "index": {
        const parent = this.placeInfo(expr.object, unknownCode);
        const under = underlyingType(parent.type);
        if (under === "string") {
          err("Strings are immutable: cannot write to or borrow a single character of a string (build a new string with slice/concatenation instead)", expr.line, expr.column, "KRY4013");
        }
        if (!under.startsWith("arr:")) {
          err(`Indexing a value of type ${typeDisplay(parent.type)}, which is not an array`, expr.line, expr.column, "KRY3002");
        }
        const idxType = this.infer(expr.index, false);
        if (idxType !== "i64") err(`Array index must be i64, got ${typeDisplay(idxType)}`, expr.index.line, expr.index.column, "KRY3004");
        return { type: arrayElemType(under), rootSym: parent.rootSym, access: parent.access };
      }
      case "unary": {
        if (expr.operator !== "*") err("Invalid assignment or borrow target", expr.line, expr.column, "KRY4013");
        const operandPlace = expr.operand.kind === "variable" || expr.operand.kind === "field" || expr.operand.kind === "unary"
          ? this.placeInfo(expr.operand, unknownCode)
          : null;
        const operandType = operandPlace?.type ?? this.infer(expr.operand, false);
        const r = refInfo(operandType);
        if (!r) err(`Cannot dereference a value of type ${typeDisplay(operandType)}`, expr.line, expr.column, "KRY3002");
        return {
          type: r.inner,
          rootSym: operandPlace?.rootSym,
          access: r.mutable ? "mut" : "shared",
        };
      }
      default:
        return err("Invalid assignment or borrow target (expected a variable, field, or *reference)", expr.line, expr.column, "KRY4013");
    }
  }

  private checkAssignment(stmt: Extract<Statement, { kind: "assignment" }>): void {
    const target = stmt.target;
    const place = this.placeInfo(target, "KRY3015");
    const targetVar = target.kind === "variable" ? this.lookup(target.name) : undefined;
    const opLoc = { line: target.line, column: target.column };

    if (stmt.operator === "=") {
      const isBareVariable = target.kind === "variable";
      if (place.access === "shared" && !isBareVariable) {
        err("Cannot write through a shared reference (use &mut to obtain a writable reference)", stmt.line, stmt.column, "KRY4007");
      }
      if (place.access === "owned") {
        const root = place.rootSym!;
        if (!root.mutable) err(`Cannot assign to const variable '${root.name}'`, stmt.line, stmt.column, "KRY3009");
        if (targetVar) {
          // Whole-variable assignment reinitialises a moved variable.
          this.ensureCanAssign(root, opLoc.line, opLoc.column);
        } else {
          if (root.moved) err(`Cannot assign to a field of moved value '${root.name}'`, target.line, target.column, "KRY4001");
          this.ensureCanAssign(root, opLoc.line, opLoc.column);
        }
      } else if (isBareVariable) {
        // Writing the variable's own slot — including rebinding a reference
        // variable to a new borrow — is not a write through the reference,
        // so KRY4007 does not apply; the usual slot rules do.
        const root = targetVar!;
        if (!root.mutable) err(`Cannot assign to const variable '${root.name}'`, stmt.line, stmt.column, "KRY3009");
        this.ensureCanAssign(root, opLoc.line, opLoc.column);
      }
      const result = this.inferFull(stmt.value, true);
      if (result.type === "void") err("Cannot assign a void value", stmt.value.line, stmt.value.column, "KRY3014");
      if (result.type !== place.type) {
        err(`Cannot assign ${typeDisplay(result.type)} to ${typeDisplay(place.type)}`, stmt.line, stmt.column, "KRY3004");
      }
      if (targetVar) {
        for (const rec of [...targetVar.borrowing]) this.releaseRecord(rec);
        targetVar.moved = false;
        if (isReferenceType(targetVar.type)) this.attachBorrows(result.borrows, targetVar);
      }
      return;
    }

    // Compound assignment reads and writes the place.
    if (place.access === "shared" && target.kind !== "variable") {
      err("Cannot write through a shared reference (use &mut to obtain a writable reference)", stmt.line, stmt.column, "KRY4007");
    }
    if (place.access === "owned") {
      const root = place.rootSym!;
      if (!root.mutable) err(`Cannot assign to const variable '${root.name}'`, stmt.line, stmt.column, "KRY3009");
      if (root.moved) err(`Use of moved value '${root.name}'`, target.line, target.column, "KRY4001");
      this.ensureCanRead(root, opLoc.line, opLoc.column);
    }
    const rhs = this.infer(stmt.value, false);
    if (stmt.operator === "+=" && place.type === "string") {
      // String concat-assign (v0.5.1): reads (borrows) the place and
      // rewrites it with the concatenation; the place stays usable.
      if (rhs !== "string" && underlyingType(rhs) !== "string") err(`Operator '+=' on a string target requires a string operand, got ${typeDisplay(rhs)}`, stmt.value.line, stmt.value.column, "KRY3002");
      return;
    }
    if (!isNumeric(place.type)) err(`Operator '${stmt.operator}' requires a numeric target, got ${typeDisplay(place.type)}`, stmt.line, stmt.column, "KRY3002");
    if (!isNumeric(rhs)) err(`Operator '${stmt.operator}' requires numeric operands`, stmt.value.line, stmt.value.column, "KRY3002");
    if (stmt.operator === "%=" && (place.type !== "i64" || rhs !== "i64")) {
      err("Operator '%=' requires i64 operands", stmt.line, stmt.column, "KRY3002");
    }
    if ((stmt.operator === "/=" || stmt.operator === "%=") && stmt.value.kind === "number" && stmt.value.value === 0) {
      err("Division by zero", stmt.value.line, stmt.value.column, "KRY3005");
    }
    const result: ResolvedType = place.type === "f64" || rhs === "f64" ? "f64" : "i64";
    if (result !== place.type) {
      err(`Cannot assign ${result} result of '${stmt.operator}' to ${typeDisplay(place.type)}; use an explicit cast such as f64(...)`, stmt.line, stmt.column, "KRY3004");
    }
  }

  // ---- expressions ----

  private infer(expr: Expr, moveRoot: boolean): ResolvedType {
    return this.inferFull(expr, moveRoot).type;
  }

  private inferFull(expr: Expr, moveRoot: boolean): InferResult {
    switch (expr.kind) {
      case "number": {
        if (expr.isFloat) {
          if (!Number.isFinite(expr.value)) err(`Floating-point literal '${expr.raw}' is out of range`, expr.line, expr.column, "KRY3002");
          return { type: "f64", borrows: [] };
        }
        if (BigInt(expr.raw) > 9223372036854775807n) {
          err(`Integer literal '${expr.raw}' exceeds the i64 range`, expr.line, expr.column, "KRY3002");
        }
        return { type: "i64", borrows: [] };
      }
      case "string": return { type: "string", borrows: [] };
      case "bool": return { type: "bool", borrows: [] };
      case "variable": return this.inferVariable(expr, moveRoot);
      case "field": return this.inferField(expr, moveRoot);
      case "reference": return this.inferReference(expr);
      case "structLiteral": return this.inferStructLiteral(expr);
      case "unary": return this.inferUnary(expr, moveRoot);
      case "binary": return { type: this.inferBinary(expr), borrows: [] };
      case "call": return this.inferCall(expr);
      case "index": return this.inferIndex(expr, moveRoot);
      case "arrayLiteral": return this.inferArrayLiteral(expr);
      case "spawn": return this.inferSpawn(expr);
      case "chanCreate": {
        if (this.profile === "minimal") {
          err("chan<T>() is not part of the minimal runtime profile (rebuild with --runtime standard)", expr.line, expr.column, "KRY3101");
        }
        if (expr.elem !== "i64" && expr.elem !== "f64" && expr.elem !== "bool") {
          err(`Channel element type must be i64, f64 or bool in v0.3, got '${expr.elem}'`, expr.line, expr.column, "KRY3029");
        }
        return { type: `chan:${expr.elem}`, borrows: [] };
      }
    }
  }

  private inferVariable(expr: Extract<Expr, { kind: "variable" }>, moveRoot: boolean): InferResult {
    const sym = this.lookup(expr.name);
    if (!sym) err(`Unknown variable '${expr.name}'`, expr.line, expr.column, "KRY3001");
    sym.used = true;
    if (sym.moved) {
      if (isMutableRefType(sym.type)) {
        err(`Use of moved mutable reference '${expr.name}'`, expr.line, expr.column, "KRY4008");
      }
      err(`Use of moved value '${expr.name}'; it was transferred earlier. Reassign it before use`, expr.line, expr.column, "KRY4001");
    }
    if (isReferenceType(sym.type)) {
      if (moveRoot && isMutableRefType(sym.type)) {
        sym.moved = true;
        return { type: sym.type, borrows: [...sym.borrowing] };
      }
      if (moveRoot) {
        // Shared references are Copy: hand out clones of the records.
        const clones = sym.borrowing.map((r) => ({ ...r, borrowerSym: null as Symbol | null }));
        return { type: sym.type, borrows: clones };
      }
      return { type: sym.type, borrows: [] };
    }
    if (moveRoot) {
      this.ensureCanMove(sym, expr.line, expr.column);
      if (!this.isCopyType(sym.type)) sym.moved = true;
      return { type: sym.type, borrows: [] };
    }
    this.ensureCanRead(sym, expr.line, expr.column);
    return { type: sym.type, borrows: [] };
  }

  private inferField(expr: Extract<Expr, { kind: "field" }>, moveRoot: boolean): InferResult {
    // Enum variant: EnumName.Variant where EnumName is not a variable.
    if (expr.object.kind === "variable" && this.enums.has(expr.object.name) && !this.lookup(expr.object.name)) {
      const info = this.enums.get(expr.object.name)!;
      if (!info.variants.includes(expr.name)) {
        err(`Unknown variant '${expr.name}' of enum ${expr.object.name}`, expr.line, expr.column, "KRY3025");
      }
      return { type: `enum:${info.name}`, borrows: [] };
    }
    const obj = this.inferFull(expr.object, false);
    const under = underlyingType(obj.type);
    if (!under.startsWith("struct:")) {
      err(`Field access on a value of type ${typeDisplay(obj.type)}, which is not a struct`, expr.line, expr.column, "KRY3002");
    }
    const info = this.structs.get(under.slice(7))!;
    const field = info.fields.find((f) => f.name === expr.name);
    if (!field) err(`Struct ${info.name} has no field '${expr.name}'`, expr.line, expr.column, "KRY3022");
    if (moveRoot && !this.isCopyType(field.type)) {
      if (isReferenceType(obj.type)) {
        err(`Cannot move the field '${expr.name}' out of a borrowed value`, expr.line, expr.column, "KRY4011");
      }
      err(`Cannot move the field '${expr.name}' out of '${info.name}' in v0.3 (move the whole value, or copy the field first if it is a Copy type)`, expr.line, expr.column, "KRY4011");
    }
    return { type: field.type, borrows: [] };
  }

  private inferIndex(expr: Extract<Expr, { kind: "index" }>, moveRoot: boolean): InferResult {
    const obj = this.inferFull(expr.object, false);
    const under = underlyingType(obj.type);
    if (under === "string") {
      // Code-point indexing (v0.5.1): s[i] is the one-code-point
      // string at code-point index i; the source string is borrowed.
      const idxType = this.infer(expr.index, false);
      if (idxType !== "i64") err(`String index must be i64, got ${typeDisplay(idxType)}`, expr.index.line, expr.index.column, "KRY3004");
      return { type: "string", borrows: obj.borrows };
    }
    if (!under.startsWith("arr:")) {
      err(`Indexing a value of type ${typeDisplay(obj.type)}, which is not an array`, expr.line, expr.column, "KRY3002");
    }
    const idxType = this.infer(expr.index, false);
    if (idxType !== "i64") err(`Array index must be i64, got ${typeDisplay(idxType)}`, expr.index.line, expr.index.column, "KRY3004");
    const elem = arrayElemType(under);
    if (moveRoot && !this.isCopyType(elem)) {
      if (isReferenceType(obj.type)) {
        err(`Cannot move an element out of a borrowed array`, expr.line, expr.column, "KRY4011");
      }
      err(`Cannot move an element out of an array in v0.4 (move the whole array, or copy the element first if it is a Copy type)`, expr.line, expr.column, "KRY4011");
    }
    return { type: elem, borrows: obj.borrows };
  }

  private inferArrayLiteral(expr: Extract<Expr, { kind: "arrayLiteral" }>): InferResult {
    if (expr.elements.length === 0) {
      err(`Empty array literal has no element type; annotate the declaration with a [T; N] type instead`, expr.line, expr.column, "KRY3031");
    }
    let elem: ResolvedType | undefined;
    const borrows: BorrowRecord[] = [];
    for (const el of expr.elements) {
      const r = this.inferFull(el, true);
      if (elem === undefined) elem = r.type;
      else if (r.type !== elem) {
        err(`Array literal elements must all have the same type (first element is ${typeDisplay(elem)}, this one is ${typeDisplay(r.type)})`, el.line, el.column, "KRY3004");
      }
      borrows.push(...r.borrows);
    }
    return { type: `arr:${elem!}:${expr.elements.length}`, borrows };
  }

  private inferReference(expr: Extract<Expr, { kind: "reference" }>): InferResult {
    const operand = expr.operand;
    // Borrowing a reference variable itself (&r) is not supported; &*r is the reborrow form.
    if (operand.kind === "variable") {
      const sym = this.lookup(operand.name);
      if (sym && isReferenceType(sym.type)) {
        err(`Cannot borrow the reference variable '${operand.name}' itself; use &*${operand.name} to reborrow its pointee`, expr.line, expr.column, "KRY4013");
      }
    }
    const place = this.placeInfo(operand, "KRY3001");
    const root = place.rootSym;
    if (root?.moved && place.access === "owned") {
      err(`Cannot borrow moved value '${root.name}'`, expr.line, expr.column, "KRY4001");
    }
    if (expr.mutable) {
      if (place.access === "shared") {
        err("Cannot create a mutable reference through a shared reference", expr.line, expr.column, "KRY4007");
      }
      if (place.access === "owned" && root) {
        if (!root.mutable) err(`Cannot create a mutable borrow of immutable variable '${root.name}'`, expr.line, expr.column, "KRY4009");
        this.ensureCanBorrowMut(root, expr.line, expr.column);
      }
    } else if (place.access === "owned" && root) {
      this.ensureCanBorrowShared(root, expr.line, expr.column);
    }
    const resultType = `${expr.mutable ? "&mut " : "&"}${place.type}`;
    const rec: BorrowRecord = {
      root: root ?? null,
      kind: expr.mutable ? "mut" : "shared",
      borrowerSym: null,
      line: expr.line,
      column: expr.column,
    };
    this.borrows.push(rec);
    return { type: resultType, borrows: [rec] };
  }

  private inferStructLiteral(expr: Extract<Expr, { kind: "structLiteral" }>): InferResult {
    const info = this.structs.get(expr.typeName);
    if (!info) err(`Unknown struct '${expr.typeName}'`, expr.line, expr.column, "KRY3021");
    const provided = new Map<string, Expr>();
    for (const f of expr.fields) {
      if (provided.has(f.name)) err(`Duplicate field '${f.name}' in struct literal`, f.line, f.column, "KRY3023");
      provided.set(f.name, f.value);
      if (!info.fields.some((df) => df.name === f.name)) {
        err(`Struct ${info.name} has no field '${f.name}'`, f.line, f.column, "KRY3022");
      }
    }
    for (const df of info.fields) {
      if (!provided.has(df.name)) err(`Missing field '${df.name}' in struct literal for ${info.name}`, expr.line, expr.column, "KRY3023");
    }
    for (const f of expr.fields) {
      const declared = info.fields.find((df) => df.name === f.name)!;
      const actual = this.infer(f.value, true);
      if (actual !== declared.type) {
        err(`Cannot assign ${typeDisplay(actual)} to field '${f.name}' of type ${typeDisplay(declared.type)}`, f.value.line, f.value.column, "KRY3004");
      }
    }
    return { type: `struct:${info.name}`, borrows: [] };
  }

  private inferUnary(expr: Extract<Expr, { kind: "unary" }>, moveRoot: boolean): InferResult {
    if (expr.operator === "*") {
      const operand = this.inferFull(expr.operand, false);
      const r = refInfo(operand.type);
      if (!r) err(`Cannot dereference a value of type ${typeDisplay(operand.type)}`, expr.line, expr.column, "KRY3002");
      if (moveRoot && !this.isCopyType(r.inner)) {
        err("Cannot move a value out of a dereference", expr.line, expr.column, "KRY4011");
      }
      return { type: r.inner, borrows: [] };
    }
    const t = this.infer(expr.operand, false);
    if (expr.operator === "-") {
      if (!isNumeric(t)) err(`Unary '-' requires a numeric operand, got ${typeDisplay(t)}`, expr.line, expr.column, "KRY3018");
      return { type: t, borrows: [] };
    }
    if (t !== "bool") err(`Unary '!' requires a bool operand, got ${typeDisplay(t)}`, expr.line, expr.column, "KRY3018");
    return { type: "bool", borrows: [] };
  }

  private inferBinary(expr: Extract<Expr, { kind: "binary" }>): ResolvedType {
    const op = expr.operator;
    if (op === "&&" || op === "||") {
      const l = this.infer(expr.left, false);
      const r = this.infer(expr.right, false);
      if (l !== "bool" || r !== "bool") err(`Operator '${op}' requires bool operands, got ${typeDisplay(l)} and ${typeDisplay(r)}`, expr.line, expr.column, "KRY3002");
      return "bool";
    }
    const l = this.infer(expr.left, false);
    const r = this.infer(expr.right, false);
    if (op === "==" || op === "!=") {
      if (isNumeric(l) && isNumeric(r)) return "bool";
      if (l === r && (l === "string" || l === "bool" || l.startsWith("enum:"))) return "bool";
      err(`Cannot compare ${typeDisplay(l)} and ${typeDisplay(r)} with '${op}'`, expr.line, expr.column, "KRY3002");
    }
    if (op === "<" || op === "<=" || op === ">" || op === ">=") {
      if (isNumeric(l) && isNumeric(r)) return "bool";
      err(`Operator '${op}' requires numeric operands, got ${typeDisplay(l)} and ${typeDisplay(r)}`, expr.line, expr.column, "KRY3002");
    }
    if (op === "+" && underlyingType(l) === "string" && underlyingType(r) === "string") {
      // String concatenation (v0.5.1): operands are borrowed, the
      // result owns a fresh buffer.
      return "string";
    }
    if (!isNumeric(l) || !isNumeric(r)) {
      err(`Arithmetic operator '${op}' requires numeric operands, got ${typeDisplay(l)} and ${typeDisplay(r)}`, expr.line, expr.column, "KRY3002");
    }
    if (op === "%" && (l !== "i64" || r !== "i64")) {
      err("Operator '%' requires i64 operands; use f64(...) if needed", expr.line, expr.column, "KRY3002");
    }
    if ((op === "/" || op === "%") && expr.right.kind === "number" && expr.right.value === 0) {
      err("Division by zero", expr.right.line, expr.right.column, "KRY3005");
    }
    return l === "f64" || r === "f64" ? "f64" : "i64";
  }

  private inferSpawn(expr: Extract<Expr, { kind: "spawn" }>): InferResult {
    if (this.profile === "minimal") {
      err("spawn is not part of the minimal runtime profile (rebuild with --runtime standard)", expr.line, expr.column, "KRY3101");
    }
    const sig = this.functions.get(expr.name);
    if (!sig || sig.builtin) err(`Spawn target '${expr.name}' is not a declared function`, expr.line, expr.column, "KRY3006");
    if (sig.returnType !== "void") {
      err(`Spawned function '${expr.name}' must return void in v0.3; send its result back over a channel`, expr.line, expr.column, "KRY3030");
    }
    if (expr.args.length !== sig.params.length) {
      err(`Function '${expr.name}' expects ${sig.params.length} argument(s), got ${expr.args.length}`, expr.line, expr.column, "KRY3007");
    }
    const allBorrows: BorrowRecord[] = [];
    for (let i = 0; i < expr.args.length; i++) {
      const result = this.inferFull(expr.args[i], true);
      if (isReferenceType(result.type)) {
        err(
          `Cannot pass ${typeDisplay(result.type)} to spawned task '${expr.name}': borrowed data may not cross threads in v0.3; pass an owned value instead (a channel endpoint is transferred by value)`,
          expr.args[i].line, expr.args[i].column, "KRY4014",
        );
      }
      const paramType = sig.params[i].type;
      if (result.type !== paramType) {
        err(`Cannot pass ${typeDisplay(result.type)} to parameter '${sig.params[i].name}' of type ${typeDisplay(paramType)}`, expr.args[i].line, expr.args[i].column, "KRY3004");
      }
      allBorrows.push(...result.borrows);
    }
    // Arguments are snapshotted (transferred) at spawn time; no borrow
    // extends into the task.
    for (const rec of allBorrows) this.releaseRecord(rec);
    return { type: "task", borrows: [] };
  }

  private inferCall(expr: Extract<Expr, { kind: "call" }>): InferResult {
    const sig = this.functions.get(expr.callee);
    if (!sig) err(`Unknown function '${expr.callee}'`, expr.line, expr.column, "KRY3006");
    if (sig.builtin === "slice") {
      if (expr.args.length !== 2 && expr.args.length !== 3) {
        err(`Built-in 'slice' expects 2 argument(s) (string, start) or 3 (string, start, end), got ${expr.args.length}`, expr.line, expr.column, "KRY3007");
      }
    } else if (expr.args.length !== sig.params.length) {
      err(`Function '${expr.callee}' expects ${sig.params.length} argument(s), got ${expr.args.length}`, expr.line, expr.column, "KRY3007");
    }
    if (sig.builtin) return { type: this.inferBuiltin(sig.builtin, expr), borrows: [] };

    const argResults: InferResult[] = [];
    for (let i = 0; i < expr.args.length; i++) {
      const result = this.inferFull(expr.args[i], true);
      const paramType = sig.params[i].type;
      if (result.type !== paramType) {
        err(`Cannot pass ${typeDisplay(result.type)} to parameter '${sig.params[i].name}' of type ${typeDisplay(paramType)}; use an explicit cast if a conversion is intended`, expr.args[i].line, expr.args[i].column, "KRY3004");
      }
      argResults.push(result);
    }
    const allBorrows = argResults.flatMap((r) => r.borrows);
    if (isReferenceType(sig.returnType)) {
      // The returned reference may alias any reference argument; the
      // caller attaches these records to the receiving variable.
      return { type: sig.returnType, borrows: allBorrows };
    }
    for (const rec of allBorrows) this.releaseRecord(rec);
    return { type: sig.returnType, borrows: [] };
  }

  private inferBuiltin(name: string, expr: Extract<Expr, { kind: "call" }>): ResolvedType {
    if (name === "sha256" && this.profile === "minimal") {
      err("sha256 is not part of the minimal runtime profile (rebuild with --runtime standard)", expr.line, expr.column, "KRY3101");
    }
    if (name === "join") {
      if (this.profile === "minimal") {
        err("join is not part of the minimal runtime profile (rebuild with --runtime standard)", expr.line, expr.column, "KRY3101");
      }
      // join consumes the task handle (moves it), so joining twice is
      // caught by the usual use-after-move rule.
      const r = this.inferFull(expr.args[0], true);
      if (r.type !== "task") {
        err(`join expects a task handle (from spawn), got ${typeDisplay(r.type)}`, expr.args[0].line, expr.args[0].column, "KRY3004");
      }
      for (const rec of r.borrows) this.releaseRecord(rec);
      return "void";
    }
    if ((name === "send" || name === "recv" || name === "dup") && this.profile === "minimal") {
      err(`${name} is not part of the minimal runtime profile (rebuild with --runtime standard)`, expr.line, expr.column, "KRY3101");
    }
    const argTypes = expr.args.map((a) => this.infer(a, false));
    const mismatch = (expected: string) =>
      err(`Built-in '${name}' expects ${expected}, got ${argTypes.map(typeDisplay).join(", ")}`, expr.line, expr.column, "KRY3004");
    const isStringLike = (t: ResolvedType) => t === "string" || underlyingType(t) === "string" && isReferenceType(t);
    switch (name) {
      case "len":
        if (isArrayType(argTypes[0])) return "i64";
        if (!isStringLike(argTypes[0])) mismatch("a string argument (byte length) or an array (fixed length)");
        return "i64";
      case "chars":
        if (!isStringLike(argTypes[0])) mismatch("a string argument (code-point count)");
        return "i64";
      case "slice":
        if (!isStringLike(argTypes[0]) || argTypes[1] !== "i64" || (argTypes.length === 3 && argTypes[2] !== "i64")) {
          mismatch("slice(string, start[, end]) with i64 indices");
        }
        return "string";
      case "sha256":
        if (!isStringLike(argTypes[0])) mismatch("a string argument");
        return "string";
      case "abs":
        if (!isNumeric(argTypes[0])) mismatch("a numeric argument");
        return argTypes[0];
      case "min": case "max":
        if (!isNumeric(argTypes[0]) || argTypes[0] !== argTypes[1]) {
          mismatch("two arguments of the same numeric type (use i64(...) or f64(...) to convert explicitly)");
        }
        return argTypes[0];
      case "i64":
        if (!isNumeric(argTypes[0])) mismatch("a numeric argument");
        return "i64";
      case "f64":
        if (!isNumeric(argTypes[0])) mismatch("a numeric argument");
        return "f64";
      case "send": {
        const elem = argTypes[0].startsWith("chan:") ? argTypes[0].slice(5) : null;
        if (!elem || argTypes[1] !== elem) mismatch("send(chan<T>, a value of type T)");
        return "void";
      }
      case "recv": {
        if (!argTypes[0].startsWith("chan:")) mismatch("a channel argument (chan<T>)");
        return argTypes[0].slice(5);
      }
      case "dup": {
        if (!argTypes[0].startsWith("chan:")) mismatch("a channel argument (chan<T>)");
        return argTypes[0];
      }
      default:
        return err(`Unknown built-in '${name}'`, expr.line, expr.column, "KRY3006");
    }
  }
}
