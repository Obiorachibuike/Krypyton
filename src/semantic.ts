import {
  Expr, FunctionDecl, Program, ReceiverKind, ResolvedType, Statement, TypeRef,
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
  /** Granted capabilities (Stage 4). Undefined = all known capabilities
   *  granted (legacy behaviour). When set, any effective capability
   *  outside the set is KRY6002 at its use site. */
  capabilities?: string[];
}

/** Capabilities known to the checker (Stage 4 `needs { ... }`).
 *  `io` (say), `hash` (sha256), and `thread` (spawn/channels) gate
 *  current built-ins; the rest are reserved for the stdlib modules
 *  that will consume them, so declarations can be written ahead. */
export const KNOWN_CAPABILITIES: readonly string[] = [
  "io", "hash", "thread", "fs", "net", "time", "env", "rand",
];

interface FnSig {
  name: string;
  params: { name: string; type: ResolvedType }[];
  returnType: ResolvedType;
  builtin?: string;
  /** Generic type parameters (Stage 4); empty for ordinary functions. */
  typeParams: string[];
  /** Declared capabilities from `needs { ... }`; undefined = no clause. */
  needs?: string[];
  /** The declaration this signature was registered from (templates). */
  decl?: FunctionDecl;
  line: number;
  column: number;
}

/** Built-in array methods (Stage 6b): receiver kind + the element
 *  constraint enforced before a concrete clone is synthesized.
 *  `len`/`is_empty` also exist for strings (see ensureStringMethod). */
const ARRAY_METHODS: Record<string, { kind: "shared" | "mut"; needs: "any" | "eq" | "copy" | "num" | "string" }> = {
  len: { kind: "shared", needs: "any" },
  is_empty: { kind: "shared", needs: "any" },
  contains: { kind: "shared", needs: "eq" },
  index_of: { kind: "shared", needs: "eq" },
  count: { kind: "shared", needs: "eq" },
  first: { kind: "shared", needs: "copy" },
  last: { kind: "shared", needs: "copy" },
  sum: { kind: "shared", needs: "num" },
  min: { kind: "shared", needs: "num" },
  max: { kind: "shared", needs: "num" },
  reverse: { kind: "shared", needs: "copy" },
  join: { kind: "shared", needs: "string" },
  fill: { kind: "mut", needs: "copy" },
  swap: { kind: "mut", needs: "copy" },
  sort: { kind: "mut", needs: "num" },
  rotate: { kind: "mut", needs: "copy" },
};
const ARRAY_METHOD_NAMES = Object.keys(ARRAY_METHODS);
const STRING_METHOD_NAMES = ["len", "is_empty"];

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

export const BUILTIN_NAMES: readonly string[] = [
  "len", "chars", "slice", "sha256", "abs", "min", "max", "i64", "f64",
  "send", "recv", "join", "dup", "drop",
  // Stage 4: Option/Result constructors and eliminators.
  "some", "none", "ok", "err", "isSome", "isNone", "isOk", "isErr", "unwrapOr",
];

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
  if (t.startsWith("param:")) return t.slice(6);
  if (t.startsWith("struct:")) {
    const name = t.slice(7);
    // Synthesized instantiations display readably: Option__i64 -> Option<i64>.
    const m = /^(Option|Result)__(.+)$/.exec(name);
    if (m) {
      const args = m[2].split("_").map((a) => (a === "i64" || a === "f64" || a === "bool" || a === "string" ? a : a));
      return `${m[1]}<${args.join(", ")}>`;
    }
    if (name.includes("<")) return name; // abstract instantiation: Pair<param:T> shows T via param: handling below
    return name.replace(/<param:/g, "<").replace(/>/g, ">");
  }
  if (t.startsWith("enum:")) return t.slice(5);
  if (t.startsWith("chan:")) return `chan<${t.slice(5)}>`;
  if (t.startsWith("arr:")) return `[${typeDisplay(arrayElemType(t))}; ${arrayLenOf(t)}]`;
  return t;
}

/** Bounds of a refined integer type `i64[lo,hi]` (Stage 4
 *  refinement-lite), or null for non-refined types. */
export function refinedBounds(t: ResolvedType): [number, number] | null {
  const m = /^i64\[(-?\d+),(-?\d+)\]$/.exec(t);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export function isRefinedInt(t: ResolvedType): boolean {
  return refinedBounds(t) !== null;
}

/** Whether a resolved type mentions a generic type parameter
 *  (`param:T`), i.e. it only exists inside a generic definition. */
export function typeContainsParam(t: ResolvedType): boolean {
  return t.startsWith("param:") || t.includes("<param:") || t.startsWith("arr:param:") ||
    (t.startsWith("arr:") && typeContainsParam(arrayElemType(t))) ||
    (t.startsWith("&") && typeContainsParam(refInfo(t)!.inner));
}

const PRIMITIVES: ReadonlySet<string> = new Set(["i64", "f64", "string", "bool", "void"]);

function isNumeric(t: ResolvedType): boolean {
  return t === "i64" || t === "f64" || isRefinedInt(t);
}

function err(message: string, line: number, column: number, code: string): never {
  throw new KryptonError(message, line, column, code);
}

export function checkProgram(program: Program, options?: CheckOptions): void {
  checkProgramDetailed(program, options);
}

export function checkProgramDetailed(program: Program, options?: CheckOptions): CheckResult {
  return new Checker(program, options?.runtimeProfile ?? "standard", options?.capabilities).run();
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
  // ---- Stage 4: generics, Option/Result synthesis, capabilities ----
  /** Generic struct templates by name (including built-in Option/Result). */
  private genericTemplates = new Map<string, { typeParams: string[]; fields: { name: string; type: TypeRef; line: number; column: number }[]; line: number; column: number }>();
  /** Instantiation origin: synthesized struct name -> template + arg types. */
  private synthOrigin = new Map<string, { template: string; args: ResolvedType[] }>();
  private optPayloads = new Map<string, ResolvedType>();
  private resPayloads = new Map<string, [ResolvedType, ResolvedType]>();
  /** Type-variable environment while registering/checking a generic
   *  definition: `T` -> `param:T`. */
  private typeVarEnv = new Map<string, ResolvedType>();
  /** Expected type for none()/ok()/err() inference, when a context
   *  (annotation, return, assignment, parameter, field) provides one. */
  private expectType: ResolvedType | undefined;
  /** Declared capabilities of the function being checked (null = no
   *  `needs` clause: declaration enforcement off). */
  private currentDeclaredCaps: Set<string> | null = null;
  private currentFnName: string | null = null;
  private grantedCaps: Set<string> | null;
  /** Effective (transitive) capabilities per function name. */
  private effectiveCaps = new Map<string, Set<string>>();
  /** Materialized generic clones: key -> clone function name. */
  private cloneKeys = new Map<string, string>();
  /** Method registry (Stage 6b): type/template name -> method name ->
   *  the synthesized function (`Type__name`) + receiver kind. */
  private methods = new Map<string, Map<string, { fnName: string; receiverKind: ReceiverKind }>>();
  private synthInProgress = new Set<string>();

  constructor(
    private readonly program: Program,
    private readonly profile: "minimal" | "standard",
    capabilities?: string[],
  ) {
    this.grantedCaps = capabilities ? new Set(capabilities) : null;
  }

  run(): CheckResult {
    if (this.program.imports.length > 0) {
      const imp = this.program.imports[0];
      err(`Import "${imp.path}" must be resolved by the file loader before checking (use the CLI or loadProgramFromFile)`, imp.line, imp.column, "KRY2005");
    }
    this.registerBuiltins();
    this.registerBuiltinTemplates();
    for (const e of this.program.enums) this.registerEnum(e);
    this.registerStructs();
    this.registerImpls();
    // Snapshot: generic materialization appends clones/synthesized
    // functions to program.functions during checking; those are
    // already concrete and are not re-registered by this pass.
    const initialFns = [...this.program.functions];
    for (const fn of initialFns) this.registerFunction(fn);
    this.computeEffectiveCaps(initialFns);

    this.computeSeqAndUses(this.program.statements);
    this.scopes = [new Map()];
    this.currentReturn = null;
    this.checkStatements(this.program.statements);
    this.popScope();

    for (const fn of initialFns) this.checkFunction(fn);

    return { warnings: [...new Set(this.warnings)] };
  }

  // ---- registration ----

  private registerBuiltins(): void {
    const b = (name: string, params: ResolvedType[], ret: ResolvedType) =>
      this.functions.set(name, { name, params: params.map((t, i) => ({ name: `arg${i}`, type: t })), returnType: ret, builtin: name, typeParams: [], line: 1, column: 1 });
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
    // drop's parameter type is generic (any owning type); inferBuiltin
    // validates it precisely. The declared type only fixes arity.
    b("drop", ["string"], "void");
    // Option/Result built-ins (Stage 4): types here only fix arity;
    // inferBuiltin validates payloads precisely.
    b("some", ["i64"], "struct:Option__i64");
    b("none", [], "struct:Option__i64");
    b("ok", ["i64"], "struct:Result__i64_i64");
    b("err", ["i64"], "struct:Result__i64_i64");
    b("isSome", ["i64"], "bool");
    b("isNone", ["i64"], "bool");
    b("isOk", ["i64"], "bool");
    b("isErr", ["i64"], "bool");
    b("unwrapOr", ["i64", "i64"], "i64");
  }

  // ---- Stage 4: generic templates, synthesis, capabilities ----

  private registerBuiltinTemplates(): void {
    const ref = (name: string) => ({ name, line: 1, column: 1 });
    this.genericTemplates.set("Option", {
      typeParams: ["T"],
      fields: [
        { name: "tag", type: ref("i64"), line: 1, column: 1 },
        { name: "value", type: ref("T"), line: 1, column: 1 },
      ],
      line: 1, column: 1,
    });
    this.genericTemplates.set("Result", {
      typeParams: ["T", "E"],
      fields: [
        { name: "tag", type: ref("i64"), line: 1, column: 1 },
        { name: "ok", type: ref("T"), line: 1, column: 1 },
        { name: "err", type: ref("E"), line: 1, column: 1 },
      ],
      line: 1, column: 1,
    });
  }

  private validateTypeParams(params: { name: string; line: number; column: number }[], owner: string): string[] {
    const seen = new Set<string>();
    return params.map((p) => {
      if (!/^[A-Z][A-Za-z0-9_]*$/.test(p.name)) {
        err(`Type parameter '${p.name}' of ${owner} must start with an uppercase letter`, p.line, p.column, "KRY3003");
      }
      if (p.name === "Option" || p.name === "Result") {
        err(`Type parameter '${p.name}' of ${owner} conflicts with the built-in generic type`, p.line, p.column, "KRY3003");
      }
      if (seen.has(p.name)) err(`Duplicate type parameter '${p.name}' of ${owner}`, p.line, p.column, "KRY3003");
      if (PRIMITIVES.has(p.name) || p.name === "task") err(`Type parameter '${p.name}' of ${owner} conflicts with a built-in type`, p.line, p.column, "KRY3003");
      seen.add(p.name);
      return p.name;
    });
  }

  /** Split on top-level commas (respecting <...> and [...] nesting). */
  private splitTopLevel(s: string): string[] {
    const out: string[] = [];
    let depthA = 0, depthB = 0, cur = "";
    for (const ch of s) {
      if (ch === "<") depthA++;
      else if (ch === ">") depthA--;
      else if (ch === "[") depthB++;
      else if (ch === "]") depthB--;
      if (ch === "," && depthA === 0 && depthB === 0) { out.push(cur.trim()); cur = ""; }
      else cur += ch;
    }
    if (cur.trim() !== "" || out.length > 0) out.push(cur.trim());
    return out;
  }

  /** Parse `Name<arg, arg>` written/resolved type forms. */
  private parseGenericWritten(s: string): { base: string; args: string[] } | null {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)<(.+)>$/.exec(s.trim());
    if (!m) return null;
    // The closing '>' must balance the opening '<'.
    let depth = 0;
    for (let i = m[0].indexOf("<"); i < m[0].length; i++) {
      if (m[0][i] === "<") depth++;
      else if (m[0][i] === ">") depth--;
      if (depth < 0) return null;
    }
    if (depth !== 0) return null;
    return { base: m[1], args: this.splitTopLevel(m[2]) };
  }

  private mangleType(t: ResolvedType): string {
    return t.replace(/[^A-Za-z0-9]/g, "_");
  }

  /** Canonical written form of a resolved type (for synthesized
   *  declarations and monomorphized clones). */
  private writtenOf(t: ResolvedType): string {
    const r = refInfo(t);
    if (r) return `${r.mutable ? "&mut " : "&"}${this.writtenOf(r.inner)}`;
    if (t.startsWith("param:")) return t.slice(6);
    if (t.startsWith("struct:")) return t.slice(7);
    if (t.startsWith("enum:")) return t.slice(5);
    if (t.startsWith("chan:")) return `chan<${this.writtenOf(t.slice(5))}>`;
    if (t.startsWith("arr:")) return `[${this.writtenOf(arrayElemType(t))}; ${arrayLenOf(t)}]`;
    return t;
  }

  /** Synthesize (or fetch) the concrete/abstract instantiation of a
   *  generic struct template. Concrete instantiations append a
   *  synthesized declaration to the program so every backend sees
   *  an ordinary named struct. */
  private synthStructInfo(template: string, args: ResolvedType[], line: number, column: number): StructInfo {
    const tmpl = this.genericTemplates.get(template)!;
    const abstract = args.some((a) => typeContainsParam(a));
    const name = abstract
      ? `${template}<${args.join(", ")}>`
      : `${template}__${args.map((a) => this.mangleType(a)).join("_")}`;
    const existing = this.structs.get(name);
    if (existing) return existing;
    if (this.synthInProgress.has(name)) {
      err(`Generic type '${template}' recursively instantiates itself by value`, line, column, "KRY3020");
    }
    this.synthInProgress.add(name);
    const env = new Map(tmpl.typeParams.map((p, i) => [p, args[i]]));
    const fields = tmpl.fields.map((f) => {
      const t = this.resolveType(f.type, "field", env);
      if (isReferenceType(t)) {
        err(`Struct field '${f.name}' of '${template}' cannot have a reference type (reference fields are not supported); type argument ${typeDisplay(t)} instantiates it as one`, f.line, f.column, "KRY4012");
      }
      if (t === "void") err(`Struct field '${f.name}' of '${template}' cannot have type void`, f.line, f.column, "KRY3004");
      return { name: f.name, type: t, line: f.line, column: f.column };
    });
    this.synthInProgress.delete(name);
    const decl: Program["structs"][number] = abstract
      ? { name, typeParams: tmpl.typeParams.map((p) => ({ name: p, line: tmpl.line, column: tmpl.column })), fields: tmpl.fields, line: tmpl.line, column: tmpl.column }
      : {
          name,
          fields: fields.map((f) => ({ name: f.name, type: { name: this.writtenOf(f.type), line: f.line, column: f.column }, line: f.line, column: f.column })),
          line, column,
        };
    const info: StructInfo = { name, decl, fields };
    this.structs.set(name, info);
    this.synthOrigin.set(name, { template, args });
    if (!abstract) this.program.structs.push(decl);
    if (template === "Option") this.optPayloads.set(name, args[0]);
    if (template === "Result") this.resPayloads.set(name, [args[0], args[1]]);
    return info;
  }

  private substituteType(t: ResolvedType, subst: Map<string, ResolvedType>, line = 1, column = 1): ResolvedType {
    const r = refInfo(t);
    if (r) return `${r.mutable ? "&mut " : "&"}${this.substituteType(r.inner, subst, line, column)}`;
    if (t.startsWith("param:")) return subst.get(t.slice(6)) ?? t;
    if (t.startsWith("arr:")) return `arr:${this.substituteType(arrayElemType(t), subst, line, column)}:${arrayLenOf(t)}`;
    if (t.startsWith("chan:")) return `chan:${this.substituteType(t.slice(5), subst, line, column)}`;
    if (t.startsWith("struct:")) {
      const parsed = this.parseGenericWritten(t.slice(7));
      if (parsed) {
        const args = parsed.args.map((a) => this.substituteType(a, subst, line, column));
        if (args.some((a) => typeContainsParam(a))) return `struct:${parsed.base}<${args.join(", ")}>`;
        return `struct:${this.synthStructInfo(parsed.base, args, line, column).name}`;
      }
    }
    return t;
  }

  private isAssignableType(src: ResolvedType, dst: ResolvedType): boolean {
    if (src === dst) return true;
    if (isRefinedInt(dst) && (src === "i64" || isRefinedInt(src))) return true;
    if (isRefinedInt(src) && dst === "i64") return true;
    return false;
  }

  private literalIntValue(expr: Expr): bigint | null {
    try {
      if (expr.kind === "number" && !expr.isFloat) return BigInt(expr.raw);
      if (expr.kind === "unary" && expr.operator === "-" && expr.operand.kind === "number" && !expr.operand.isFloat) {
        return -BigInt(expr.operand.raw);
      }
    } catch { return null; }
    return null;
  }

  /** Statically-known refinement violations are compile errors
   *  (KRY4016); other values are range-checked at run time by the
   *  backends at their conversion points. */
  private checkRefinementLiteral(dst: ResolvedType, expr: Expr): void {
    const b = refinedBounds(dst);
    if (!b) return;
    const lit = this.literalIntValue(expr);
    if (lit !== null && (lit < BigInt(b[0]) || lit > BigInt(b[1]))) {
      err(`Value ${lit.toString()} is outside the refined range i64[${b[0]},${b[1]}]`, expr.line, expr.column, "KRY4016");
    }
  }

  private requireAssignable(src: ResolvedType, dst: ResolvedType, expr: Expr, what: string): void {
    if (!this.isAssignableType(src, dst)) {
      err(`Cannot assign ${typeDisplay(src)} to ${what} of type ${typeDisplay(dst)}`, expr.line, expr.column, "KRY3004");
    }
    this.checkRefinementLiteral(dst, expr);
  }

  private unify(pattern: ResolvedType, actual: ResolvedType, subst: Map<string, ResolvedType>, line: number, column: number, what: string): void {
    if (pattern.startsWith("param:")) {
      const v = pattern.slice(6);
      const ex = subst.get(v);
      if (ex === undefined) { subst.set(v, actual); return; }
      if (!this.isAssignableType(ex, actual) && !this.isAssignableType(actual, ex)) {
        err(`Type mismatch for ${what}: type parameter '${v}' was inferred as ${typeDisplay(ex)} here but ${typeDisplay(actual)} there`, line, column, "KRY3004");
      }
      return;
    }
    if (this.isAssignableType(pattern, actual) && !refinedBounds(pattern) && !refinedBounds(actual)) return;
    if (pattern === actual) return;
    const rp = refInfo(pattern), ra = refInfo(actual);
    if (rp && ra && rp.mutable === ra.mutable) { this.unify(rp.inner, ra.inner, subst, line, column, what); return; }
    if (pattern.startsWith("arr:") && actual.startsWith("arr:")) {
      if (arrayLenOf(pattern) !== arrayLenOf(actual)) {
        err(`Type mismatch for ${what}: expected ${typeDisplay(pattern)}, got ${typeDisplay(actual)}`, line, column, "KRY3004");
      }
      this.unify(arrayElemType(pattern), arrayElemType(actual), subst, line, column, what);
      return;
    }
    if (pattern.startsWith("chan:") && actual.startsWith("chan:")) {
      this.unify(pattern.slice(5), actual.slice(5), subst, line, column, what);
      return;
    }
    if (pattern.startsWith("struct:") && actual.startsWith("struct:")) {
      const pp = this.parseGenericWritten(pattern.slice(7));
      const origin = this.synthOrigin.get(actual.slice(7));
      if (pp && origin && origin.template === pp.base && origin.args.length === pp.args.length) {
        pp.args.forEach((pa, i) => this.unify(pa, origin.args[i], subst, line, column, what));
        return;
      }
      const ap = this.parseGenericWritten(actual.slice(7));
      if (pp && ap && pp.base === ap.base && pp.args.length === ap.args.length) {
        pp.args.forEach((pa, i) => this.unify(pa, ap.args[i], subst, line, column, what));
        return;
      }
    }
    err(`Type mismatch for ${what}: expected ${typeDisplay(pattern)}, got ${typeDisplay(actual)}`, line, column, "KRY3004");
  }

  // ---- capabilities (Stage 4) ----

  private requireCaps(caps: Iterable<string>, line: number, column: number, what: string): void {
    const list = [...caps];
    if (list.length === 0) return;
    if (this.currentDeclaredCaps) {
      const missing = list.filter((c) => !this.currentDeclaredCaps!.has(c));
      if (missing.length > 0) {
        err(`Function '${this.currentFnName}' uses ${missing.join(", ")} (${what}) but does not declare ${missing.join(", ")} in its needs { ... } clause`, line, column, "KRY6001");
      }
    }
    if (this.grantedCaps) {
      const ungranted = list.filter((c) => !this.grantedCaps!.has(c));
      if (ungranted.length > 0) {
        err(`Capability ${ungranted.join(", ")} required by ${what} is not granted by the active capability profile`, line, column, "KRY6002");
      }
    }
  }

  private computeEffectiveCaps(fns: FunctionDecl[]): void {
    const direct = new Map<string, Set<string>>();
    const edges = new Map<string, Set<string>>();
    const builtinCaps: Record<string, string[]> = {
      sha256: ["hash"], send: ["thread"], recv: ["thread"], join: ["thread"], dup: ["thread"],
    };
    const visitExpr = (e: Expr, caps: Set<string>, callees: Set<string>): void => {
      switch (e.kind) {
        case "call":
          if (builtinCaps[e.callee]) builtinCaps[e.callee].forEach((c) => caps.add(c));
          else callees.add(e.callee);
          e.args.forEach((a) => visitExpr(a, caps, callees));
          break;
        case "spawn":
          caps.add("thread");
          callees.add(e.name);
          e.args.forEach((a) => visitExpr(a, caps, callees));
          break;
        case "chanCreate": caps.add("thread"); break;
        case "binary": visitExpr(e.left, caps, callees); visitExpr(e.right, caps, callees); break;
        case "unary": case "reference": visitExpr(e.operand, caps, callees); break;
        case "field": visitExpr(e.object, caps, callees); break;
        case "index": visitExpr(e.object, caps, callees); visitExpr(e.index, caps, callees); break;
        case "methodCall": visitExpr(e.receiver, caps, callees); e.args.forEach((a) => visitExpr(a, caps, callees)); break;
        case "arrayLiteral": e.elements.forEach((el) => visitExpr(el, caps, callees)); break;
        case "structLiteral": e.fields.forEach((f) => visitExpr(f.value, caps, callees)); break;
        default: break;
      }
    };
    const visitStmts = (stmts: Statement[], caps: Set<string>, callees: Set<string>): void => {
      for (const s of stmts) {
        switch (s.kind) {
          case "say": caps.add("io"); visitExpr(s.value, caps, callees); break;
          case "declaration": visitExpr(s.value, caps, callees); break;
          case "assignment": visitExpr(s.target, caps, callees); visitExpr(s.value, caps, callees); break;
          case "expression": visitExpr(s.value, caps, callees); break;
          case "if":
            visitExpr(s.condition, caps, callees);
            visitStmts(s.thenBranch, caps, callees);
            if (s.elseBranch) visitStmts(s.elseBranch, caps, callees);
            break;
          case "while": visitExpr(s.condition, caps, callees); visitStmts(s.body, caps, callees); break;
          case "block": visitStmts(s.statements, caps, callees); break;
          case "return": if (s.value) visitExpr(s.value, caps, callees); break;
          case "match":
            visitExpr(s.subject, caps, callees);
            s.arms.forEach((a) => visitStmts(a.body, caps, callees));
            break;
        }
      }
    };
    for (const fn of fns) {
      const caps = new Set<string>();
      const callees = new Set<string>();
      visitStmts(fn.body, caps, callees);
      direct.set(fn.name, caps);
      edges.set(fn.name, callees);
    }
    for (const fn of fns) this.effectiveCaps.set(fn.name, new Set(direct.get(fn.name)));
    // Declared needs are part of a function's effective set: callers
    // must declare everything the callee declares.
    for (const fn of fns) {
      const sig = this.functions.get(fn.name);
      if (sig?.needs) sig.needs.forEach((c) => this.effectiveCaps.get(fn.name)!.add(c));
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const fn of fns) {
        const eff = this.effectiveCaps.get(fn.name)!;
        for (const callee of edges.get(fn.name)!) {
          const sub = this.effectiveCaps.get(callee);
          if (!sub) continue;
          for (const c of sub) if (!eff.has(c)) { eff.add(c); changed = true; }
        }
      }
    }
  }

  /** A synthesized dummy value of type `t` (for the unused payload
   *  side of none()/ok()/err()). Types without a dummy (channels,
   *  tasks, type parameters, recursive structs) are rejected. */
  private dummyExprFor(t: ResolvedType, line: number, column: number, seen = new Set<string>()): Expr {
    if (t === "i64" || isRefinedInt(t)) return { kind: "number", value: 0, raw: "0", isFloat: false, line, column };
    if (t === "f64") return { kind: "number", value: 0, raw: "0.0", isFloat: true, line, column };
    if (t === "bool") return { kind: "bool", value: false, line, column };
    if (t === "string") return { kind: "string", value: "", line, column };
    if (t.startsWith("enum:")) {
      const name = t.slice(5);
      const info = this.enums.get(name);
      if (!info) err(`Cannot synthesize a dummy value of type ${typeDisplay(t)}`, line, column, "KRY3004");
      return { kind: "field", object: { kind: "variable", name, line, column }, name: info!.variants[0], line, column };
    }
    if (t.startsWith("struct:")) {
      const name = t.slice(7);
      if (seen.has(name)) err(`Cannot synthesize a dummy value of recursive type ${typeDisplay(t)} for none()/err()`, line, column, "KRY3004");
      const info = this.structs.get(name);
      if (!info) err(`Cannot synthesize a dummy value of type ${typeDisplay(t)}`, line, column, "KRY3004");
      seen.add(name);
      const fields = info!.fields.map((f) => ({ name: f.name, value: this.dummyExprFor(f.type, line, column, new Set(seen)), line, column }));
      return { kind: "structLiteral", typeName: name, fields, line, column };
    }
    if (t.startsWith("arr:")) {
      const len = arrayLenOf(t);
      if (len > 1000) err(`Cannot synthesize a dummy array of length ${len} for none()/err()`, line, column, "KRY3004");
      const elem = arrayElemType(t);
      return { kind: "arrayLiteral", elements: Array.from({ length: len }, () => this.dummyExprFor(elem, line, column, new Set(seen))), line, column };
    }
    err(`Cannot synthesize a dummy value of type ${typeDisplay(t)} (needed to initialize the unused side of none()/ok()/err())`, line, column, "KRY3004");
  }

  /** Ensure the synthesized constructor function for an Option/Result
   *  instantiation exists (appended once to the program). */
  private ensureCtorFn(kind: "some" | "none" | "ok" | "err", args: ResolvedType[], line: number, column: number): string {
    const structName = kind === "some" || kind === "none"
      ? this.synthStructInfo("Option", [args[0]], line, column).name
      : this.synthStructInfo("Result", [args[0], args[1]], line, column).name;
    const name = `__kr_${kind}_${args.map((a) => this.mangleType(a)).join("_")}`;
    if (this.program.functions.some((f) => f.name === name)) return name;
    const num = (v: number): Expr => ({ kind: "number", value: v, raw: String(v), isFloat: false, line, column });
    const param = (n: string): Expr => ({ kind: "variable", name: n, line, column });
    const lit = (fields: { name: string; value: Expr }[]): Expr =>
      ({ kind: "structLiteral", typeName: structName, fields: fields.map((f) => ({ ...f, line, column })), line, column });
    let params: FunctionDecl["params"];
    let body: Statement[];
    if (kind === "some") {
      params = [{ name: "value", type: { name: this.writtenOf(args[0]), line, column }, line, column }];
      body = [{ kind: "return", value: lit([{ name: "tag", value: num(1) }, { name: "value", value: param("value") }]), line, column }];
    } else if (kind === "none") {
      params = [];
      body = [{ kind: "return", value: lit([{ name: "tag", value: num(0) }, { name: "value", value: this.dummyExprFor(args[0], line, column) }]), line, column }];
    } else if (kind === "ok") {
      params = [{ name: "value", type: { name: this.writtenOf(args[0]), line, column }, line, column }];
      body = [{ kind: "return", value: lit([{ name: "tag", value: num(1) }, { name: "ok", value: param("value") }, { name: "err", value: this.dummyExprFor(args[1], line, column) }]), line, column }];
    } else {
      params = [{ name: "value", type: { name: this.writtenOf(args[1]), line, column }, line, column }];
      body = [{ kind: "return", value: lit([{ name: "tag", value: num(0) }, { name: "ok", value: this.dummyExprFor(args[0], line, column) }, { name: "err", value: param("value") }]), line, column }];
    }
    this.program.functions.push({
      name, params,
      returnType: { name: structName, line, column },
      body, line, column,
    });
    return name;
  }

  /** Rewrite a written type (possibly containing this template's type
   *  parameters) to its concrete written form under `subst`, folding
   *  generic instantiations to synthesized concrete names. */
  private concretizeWritten(written: string, subst: Map<string, ResolvedType>): string {
    const r = refInfo(written);
    const prefix = r ? (r.mutable ? "&mut " : "&") : "";
    let b = r ? r.inner : written;
    for (const [param, t] of subst) {
      const re = new RegExp(`\\b${param.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g");
      b = b.replace(re, this.writtenOf(t));
    }
    const parsed = this.parseGenericWritten(b);
    if (parsed && this.genericTemplates.has(parsed.base)) {
      const argTypes = parsed.args.map((a) => this.resolveType({ name: a, line: 1, column: 1 }, "let", new Map()));
      return prefix + this.synthStructInfo(parsed.base, argTypes, 1, 1).name;
    }
    return prefix + b;
  }

  /** Materialize a concrete clone of a generic function under the
   *  given substitution (monomorphization): appends an ordinary
   *  function declaration, rewrites inner generic calls, and
   *  returns the clone's name. */
  private materializeGeneric(sig: FnSig, subst: Map<string, ResolvedType>, line: number, column: number): string {
    const args = sig.typeParams.map((tp) => subst.get(tp)!);
    const key = `${sig.name}<${args.join(",")}>`;
    const existing = this.cloneKeys.get(key);
    if (existing) return existing;
    if (this.cloneKeys.size > 512) {
      err(`Generic instantiation limit exceeded while monomorphizing '${sig.name}' (infinitely recursive generic instantiation?)`, line, column, "KRY3004");
    }
    const cloneName = `__kr_gen_${sig.name}__${args.map((a) => this.mangleType(a)).join("_")}`;
    this.cloneKeys.set(key, cloneName);
    if (this.program.functions.some((f) => f.name === cloneName)) return cloneName;
    const tmpl = sig.decl!;
    const body = structuredClone(tmpl.body);
    this.transformCloneBody(body, subst);
    this.program.functions.push({
      name: cloneName,
      params: tmpl.params.map((p, i) => ({
        name: p.name,
        type: { name: this.writtenOf(this.substituteType(sig.params[i].type, subst, p.line, p.column)), line: p.line, column: p.column },
        line: p.line, column: p.column,
      })),
      returnType: { name: this.writtenOf(this.substituteType(sig.returnType, subst, tmpl.returnType.line, tmpl.returnType.column)), line: tmpl.returnType.line, column: tmpl.returnType.column },
      needs: tmpl.needs ? [...tmpl.needs] : undefined,
      body,
      line: tmpl.line, column: tmpl.column,
    });
    return cloneName;
  }

  private transformCloneBody(stmts: Statement[], subst: Map<string, ResolvedType>): void {
    const visitExpr = (e: Expr): void => {
      switch (e.kind) {
        case "call": {
          if ((e.callee === "some" || e.callee === "none" || e.callee === "ok" || e.callee === "err") && e.typeArgs) {
            const args2 = e.typeArgs.map((t) => this.substituteType(t, subst, e.line, e.column));
            e.typeArgs = args2;
            if (!args2.some((a) => typeContainsParam(a))) {
              e.callee = this.ensureCtorFn(e.callee, args2, e.line, e.column);
            }
          } else if (e.typeArgs) {
            const inner = this.functions.get(e.callee);
            if (inner && inner.typeParams.length > 0) {
              const args2 = e.typeArgs.map((t) => this.substituteType(t, subst, e.line, e.column));
              e.typeArgs = args2;
              const subst2 = new Map(inner.typeParams.map((tp, i) => [tp, args2[i]]));
              if (!args2.some((a) => typeContainsParam(a))) {
                e.callee = this.materializeGeneric(inner, subst2, e.line, e.column);
              }
            }
          }
          e.args.forEach(visitExpr);
          break;
        }
        case "spawn": {
          if (e.typeArgs) {
            const inner = this.functions.get(e.name);
            if (inner && inner.typeParams.length > 0) {
              const args2 = e.typeArgs.map((t) => this.substituteType(t, subst, e.line, e.column));
              e.typeArgs = args2;
              const subst2 = new Map(inner.typeParams.map((tp, i) => [tp, args2[i]]));
              if (!args2.some((a) => typeContainsParam(a))) {
                e.name = this.materializeGeneric(inner, subst2, e.line, e.column);
              }
            }
          }
          e.args.forEach(visitExpr);
          break;
        }
        case "structLiteral":
          e.typeName = this.concretizeWritten(e.typeName, subst);
          e.fields.forEach((f) => visitExpr(f.value));
          break;
        case "binary": visitExpr(e.left); visitExpr(e.right); break;
        case "unary": case "reference": visitExpr(e.operand); break;
        case "field": visitExpr(e.object); break;
        case "index": visitExpr(e.object); visitExpr(e.index); break;
        case "methodCall": visitExpr(e.receiver); e.args.forEach(visitExpr); break;
        case "arrayLiteral": e.elements.forEach(visitExpr); break;
        default: break;
      }
    };
    const visitStmts = (list: Statement[]): void => {
      for (const s of list) {
        switch (s.kind) {
          case "declaration":
            if (s.declaredType) s.declaredType = { ...s.declaredType, name: this.concretizeWritten(s.declaredType.name, subst) };
            visitExpr(s.value);
            break;
          case "say": case "expression": visitExpr(s.value); break;
          case "assignment": visitExpr(s.target); visitExpr(s.value); break;
          case "if":
            visitExpr(s.condition);
            visitStmts(s.thenBranch);
            if (s.elseBranch) visitStmts(s.elseBranch);
            break;
          case "while": visitExpr(s.condition); visitStmts(s.body); break;
          case "block": visitStmts(s.statements); break;
          case "return": if (s.value) visitExpr(s.value); break;
          case "match":
            visitExpr(s.subject);
            s.arms.forEach((a) => visitStmts(a.body));
            break;
        }
      }
    };
    visitStmts(stmts);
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
    // Pass 0: generic templates (Stage 4). Templates are not concrete
    // structs; instantiations are synthesized on demand.
    for (const decl of this.program.structs) {
      if (!decl.typeParams?.length) continue;
      if (decl.name === "task") err(`Type name 'task' is reserved for spawned-task handles`, decl.line, decl.column, "KRY3017");
      if (decl.name === "Option" || decl.name === "Result") err(`Type name '${decl.name}' is reserved for the built-in generic type`, decl.line, decl.column, "KRY3017");
      if (decl.name.includes("__")) err(`Type name '${decl.name}' contains '__', reserved for generic instantiations`, decl.line, decl.column, "KRY3017");
      if (this.genericTemplates.has(decl.name) || this.structs.has(decl.name) || this.enums.has(decl.name)) {
        err(`Type '${decl.name}' is already declared`, decl.line, decl.column, "KRY3017");
      }
      const tps = this.validateTypeParams(decl.typeParams, `struct '${decl.name}'`);
      this.genericTemplates.set(decl.name, {
        typeParams: tps,
        fields: decl.fields.map((f) => ({ name: f.name, type: f.type, line: f.line, column: f.column })),
        line: decl.line, column: decl.column,
      });
    }
    // Pass 1: names, so fields may reference any declared type.
    // (Synthesized instantiations appended by an earlier check pass
    // are recognized by their `<template>__<args>` names.)
    for (const decl of this.program.structs) {
      if (decl.typeParams?.length) continue;
      if (decl.name === "task") err(`Type name 'task' is reserved for spawned-task handles`, decl.line, decl.column, "KRY3017");
      if (decl.name === "Option" || decl.name === "Result") err(`Type name '${decl.name}' is reserved for the built-in generic type`, decl.line, decl.column, "KRY3017");
      const isSynth = decl.name.includes("__") && this.genericTemplates.has(decl.name.split("__")[0]);
      if (!isSynth && decl.name.includes("__")) err(`Type name '${decl.name}' contains '__', reserved for generic instantiations`, decl.line, decl.column, "KRY3017");
      if (this.genericTemplates.has(decl.name)) {
        err(`Type '${decl.name}' is already declared`, decl.line, decl.column, "KRY3017");
      }
      if (this.structs.has(decl.name) || this.enums.has(decl.name)) {
        err(`Type '${decl.name}' is already declared`, decl.line, decl.column, "KRY3017");
      }
      this.structs.set(decl.name, { name: decl.name, decl, fields: [] });
    }
    // Pass 2: resolve field types.
    for (const decl of this.program.structs) {
      if (decl.typeParams?.length) continue;
      const info = this.structs.get(decl.name)!;
      if (!info || info.fields.length > 0) continue; // synthesized during this pass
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
    // Re-checking an already-checked program (backends re-run the
    // checker after monomorphization appended synthesized structs):
    // recover Option/Result payload registrations from the shapes of
    // synthesized instantiations so builtins stay idempotent.
    for (const info of this.structs.values()) {
      if (info.name.startsWith("Option__") && !this.optPayloads.has(info.name)) {
        const value = info.fields.find((f) => f.name === "value");
        const tag = info.fields.find((f) => f.name === "tag");
        if (value && tag?.type === "i64" && info.fields.length === 2) this.optPayloads.set(info.name, value.type);
      }
      if (info.name.startsWith("Result__") && !this.resPayloads.has(info.name)) {
        const ok = info.fields.find((f) => f.name === "ok");
        const errF = info.fields.find((f) => f.name === "err");
        const tag = info.fields.find((f) => f.name === "tag");
        if (ok && errF && tag?.type === "i64" && info.fields.length === 3) this.resPayloads.set(info.name, [ok.type, errF.type]);
      }
    }
  }

  private resolveType(
    ref: TypeRef,
    context: "let" | "param" | "return" | "field",
    env: Map<string, ResolvedType> = this.typeVarEnv,
  ): ResolvedType {
    const r = refInfo(ref.name);
    const mutable = r?.mutable ?? false;
    const base = r ? r.inner : ref.name;
    if (base === "number") {
      if (r) err("Type 'number' cannot be used as a reference type; use &i64 or &f64", ref.line, ref.column, "KRY3004");
      if (context !== "let") err(`Type 'number' is ambiguous for a ${context}; use 'i64' or 'f64' explicitly`, ref.line, ref.column, "KRY3004");
      return "number";
    }
    // Bounded-integer refinement (Stage 4): i64[lo,hi].
    const refinedMatch = /^i64\[(-?\d+),\s*(-?\d+)\]$/.exec(base);
    if (refinedMatch) {
      if (r) err("Refined integer types cannot be used behind references; use plain i64 there", ref.line, ref.column, "KRY3004");
      const lo = Number(refinedMatch[1]), hi = Number(refinedMatch[2]);
      if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo > hi) {
        err(`Invalid refinement i64[${refinedMatch[1]},${refinedMatch[2]}]: bounds must be safe integers with lower <= upper`, ref.line, ref.column, "KRY3004");
      }
      return `i64[${lo},${hi}]`;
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
      const elem = this.resolveType({ name: arrMatch[1].trim(), line: ref.line, column: ref.column }, context, env);
      if (elem === "void") {
        err(`Array element type cannot be void`, ref.line, ref.column, "KRY3031");
      }
      resolvedBase = `arr:${elem}:${len}`;
    } else if (chanMatch) {
      const elem = this.resolveType({ name: chanMatch[1].trim(), line: ref.line, column: ref.column }, context, env);
      if (elem !== "i64" && elem !== "f64" && elem !== "bool") {
        err(`Channel element type must be i64, f64 or bool, got '${typeDisplay(elem)}'`, ref.line, ref.column, "KRY3029");
      }
      resolvedBase = `chan:${elem}`;
    } else if (env.has(base)) {
      resolvedBase = env.get(base)!;
    } else if (base === "task") {
      resolvedBase = "task";
    } else if (PRIMITIVES.has(base)) resolvedBase = base;
    else if (this.parseGenericWritten(base) && this.genericTemplates.has(this.parseGenericWritten(base)!.base)) {
      const parsed = this.parseGenericWritten(base)!;
      const tmpl = this.genericTemplates.get(parsed.base)!;
      if (parsed.args.length !== tmpl.typeParams.length) {
        err(`Type '${parsed.base}' expects ${tmpl.typeParams.length} type argument(s), got ${parsed.args.length}`, ref.line, ref.column, "KRY3004");
      }
      const argTypes = parsed.args.map((a) => this.resolveType({ name: a, line: ref.line, column: ref.column }, context, env));
      resolvedBase = `struct:${this.synthStructInfo(parsed.base, argTypes, ref.line, ref.column).name}`;
    } else if (this.structs.has(base)) resolvedBase = `struct:${base}`;
    else if (this.enums.has(base)) resolvedBase = `enum:${base}`;
    else err(`Unknown type '${base}'`, ref.line, ref.column, "KRY3004");
    if (r && resolvedBase === "void") err("Cannot create a reference to void", ref.line, ref.column, "KRY3004");
    return r ? `${mutable ? "&mut " : "&"}${resolvedBase}` : resolvedBase;
  }

  private registerFunction(fn: FunctionDecl): void {
    if (fn.name === "main") err("Function name 'main' is reserved for the program entry point", fn.line, fn.column, "KRY3017");
    if (fn.name.startsWith("__kr_") && !/^__kr_(gen_|some_|none_|ok_|err_)/.test(fn.name)) {
      err(`Function name '${fn.name}' uses the '__kr_' prefix reserved for compiler-generated functions`, fn.line, fn.column, "KRY3017");
    }
    if (this.structs.has(fn.name) || this.enums.has(fn.name)) {
      err(`Function name '${fn.name}' conflicts with a type of the same name`, fn.line, fn.column, "KRY3017");
    }
    if (this.functions.has(fn.name)) {
      const existing = this.functions.get(fn.name)!;
      const what = existing.builtin ? `Built-in function '${fn.name}' cannot be redefined` : `Function '${fn.name}' is already declared`;
      err(what, fn.line, fn.column, "KRY3017");
    }
    const typeParams = fn.typeParams?.length ? this.validateTypeParams(fn.typeParams, `function '${fn.name}'`) : [];
    for (const tp of typeParams) {
      if (this.structs.has(tp) || this.enums.has(tp) || this.genericTemplates.has(tp)) {
        err(`Type parameter '${tp}' of function '${fn.name}' conflicts with a declared type`, fn.line, fn.column, "KRY3003");
      }
    }
    let needs: string[] | undefined;
    if (fn.needs) {
      needs = [];
      for (const n of fn.needs) {
        if (!KNOWN_CAPABILITIES.includes(n.name)) {
          err(`Unknown capability '${n.name}' in needs { ... } (known: ${KNOWN_CAPABILITIES.join(", ")})`, n.line, n.column, "KRY6003");
        }
        if (!needs.includes(n.name)) needs.push(n.name);
      }
    }
    const env = new Map(typeParams.map((tp) => [tp, `param:${tp}`]));
    const seen = new Set<string>();
    const params = fn.params.map((p) => {
      if (seen.has(p.name)) err(`Duplicate parameter '${p.name}'`, p.line, p.column, "KRY3016");
      seen.add(p.name);
      if (BUILTIN_NAMES.includes(p.name)) err(`Parameter name '${p.name}' conflicts with a built-in function`, p.line, p.column, "KRY3003");
      if (this.structs.has(p.name) || this.enums.has(p.name)) err(`Parameter name '${p.name}' conflicts with a type of the same name`, p.line, p.column, "KRY3003");
      return { name: p.name, type: this.resolveType(p.type, "param", env) };
    });
    this.functions.set(fn.name, {
      name: fn.name, params,
      returnType: this.resolveType(fn.returnType, "return", env),
      typeParams, needs, decl: fn,
      line: fn.line, column: fn.column,
    });
  }

  /** Register `impl` blocks (Stage 6b): synthesize one ordinary
   *  function declaration per method (`Type__name`, receiver as the
   *  first parameter) and record it in the method registry. Method
   *  calls desugar to calls of these functions, so the interpreter,
   *  KIR, and backends need no method awareness. Idempotent across
   *  re-checks (synthesized decls persist in program.functions). */
  private registerImpls(): void {
    for (const impl of this.program.impls ?? []) {
      const structInfo = this.structs.get(impl.typeName);
      const tmpl = this.genericTemplates.get(impl.typeName);
      const isEnum = this.enums.has(impl.typeName);
      if (!structInfo && !tmpl && !isEnum) {
        err(`impl block for unknown type '${impl.typeName}' (impl blocks apply to declared structs and enums)`, impl.line, impl.column, "KRY3002");
      }
      const declaredParams = tmpl ? tmpl.typeParams : (structInfo?.decl.typeParams?.map((p) => p.name) ?? []);
      if (impl.typeParams?.length) this.validateTypeParams(impl.typeParams, `impl ${impl.typeName}`);
      const implParams = impl.typeParams?.map((p) => p.name) ?? [];
      if (implParams.length !== declaredParams.length) {
        err(`impl ${impl.typeName} must declare its type parameters as <${declaredParams.join(", ")}> to match the type declaration`, impl.line, impl.column, "KRY3003");
      }
      let byName = this.methods.get(impl.typeName);
      if (!byName) { byName = new Map(); this.methods.set(impl.typeName, byName); }
      const base = implParams.length ? `${impl.typeName}<${implParams.join(", ")}>` : impl.typeName;
      for (const m of impl.methods) {
        if (byName.has(m.name)) err(`Duplicate method '${m.name}' in impl ${impl.typeName}`, m.line, m.column, "KRY3017");
        const fnName = `${impl.typeName}__${m.name}`;
        byName.set(m.name, { fnName, receiverKind: m.receiver });
        if (this.program.functions.some((f) => f.name === fnName)) continue; // synthesized on an earlier check pass
        const selfType = m.receiver === "value" ? base : m.receiver === "shared" ? `&${base}` : m.receiver === "mut" ? `&mut ${base}` : null;
        const params = (selfType ? [{ name: "self", type: { name: selfType, line: m.line, column: m.column }, line: m.line, column: m.column }] : []).concat(m.params);
        this.program.functions.push({
          name: fnName,
          typeParams: [...(impl.typeParams ?? []), ...(m.typeParams ?? [])],
          params,
          returnType: m.returnType,
          needs: m.needs ? [...m.needs] : undefined,
          body: m.body,
          line: m.line, column: m.column,
        });
      }
    }
  }

  private isCopyType(t: ResolvedType, seen = new Set<string>()): boolean {
    if (t.startsWith("param:")) return false; // unknown ownership in generic code: move-only
    if (t === "i64" || t === "f64" || t === "bool" || isRefinedInt(t)) return true;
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
    const savedEnv = this.typeVarEnv;
    const savedCaps = this.currentDeclaredCaps;
    const savedFn = this.currentFnName;
    this.typeVarEnv = new Map(sig.typeParams.map((tp) => [tp, `param:${tp}`]));
    this.currentDeclaredCaps = sig.needs ? new Set(sig.needs) : null;
    this.currentFnName = fn.name;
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
    this.typeVarEnv = savedEnv;
    this.currentDeclaredCaps = savedCaps;
    this.currentFnName = savedFn;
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
        case "methodCall": walkExpr(expr.receiver, seq); for (const a of expr.args) walkExpr(a, seq); return;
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
        let declared: ResolvedType | undefined;
        if (stmt.declaredType) declared = this.resolveType(stmt.declaredType, "let");
        const savedExpect = this.expectType;
        if (declared) this.expectType = declared;
        const result = this.inferFull(stmt.value, true);
        this.expectType = savedExpect;
        if (result.type === "void") err("Cannot use a void value as a variable initializer", stmt.value.line, stmt.value.column, "KRY3014");
        let concrete: ResolvedType = result.type;
        if (stmt.declaredType) {
          if (declared === "number") {
            if (!isNumeric(result.type)) err(`Cannot assign ${typeDisplay(result.type)} to number`, stmt.line, stmt.column, "KRY3004");
          } else {
            concrete = declared!;
            if (concrete === "void") err("A variable cannot have type void", stmt.declaredType.line, stmt.declaredType.column, "KRY3004");
            this.requireAssignable(result.type, concrete, stmt.value, `variable '${stmt.name}'`);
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
        this.requireCaps(["io"], stmt.line, stmt.column, "'say'");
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
        // Destruction annotation for the interpreter: variables moved
        // on at least one *falling-through* path (a returning branch
        // does not fall through). Mirrors the native backends' static
        // merges; the conservative sym.moved above governs usability.
        const thenFalls = !this.blockDefinitelyReturns(stmt.thenBranch);
        const elseFalls = stmt.elseBranch ? !this.blockDefinitelyReturns(stmt.elseBranch) : true;
        stmt.movedAfter = [...before.keys()]
          .filter((sym) =>
            (thenFalls ? (afterThen.get(sym) ?? false) : (before.get(sym) ?? false)) ||
            (elseFalls ? (afterElse.get(sym) ?? false) : (before.get(sym) ?? false)))
          .map((sym) => sym.name);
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
        // Falling paths: zero iterations (before) or after the body.
        stmt.movedAfter = [...before.keys()]
          .filter((sym) => (before.get(sym) ?? false) || (afterSecond.get(sym) ?? false))
          .map((sym) => sym.name);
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
          const savedExpect = this.expectType;
          this.expectType = this.currentReturn!;
          const result = this.inferFull(stmt.value, true);
          this.expectType = savedExpect;
          if (!this.isAssignableType(result.type, this.currentReturn!)) {
            err(`Cannot return ${typeDisplay(result.type)} from a function declared to return ${typeDisplay(this.currentReturn)}`, stmt.line, stmt.column, "KRY3008");
          }
          this.checkRefinementLiteral(this.currentReturn!, stmt.value);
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
    const subjectUnder = underlyingType(subjectType);
    if (!subjectUnder.startsWith("enum:")) {
      err(`Match subject must be an enum value, got ${typeDisplay(subjectType)}`, stmt.subject.line, stmt.subject.column, "KRY3026");
    }
    const enumName = subjectUnder.slice(5);
    const info = this.enums.get(enumName)!;
    const seen = new Set<string>();
    let wildcard = false;
    const before = this.snapshotMoved();
    const merged = new Map<Symbol, boolean>();
    const precise = new Map<Symbol, boolean>();
    for (const sym of before.keys()) {
      merged.set(sym, before.get(sym) ?? false);
      precise.set(sym, before.get(sym) ?? false);
    }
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
      // Destruction annotation: only falling-through arms contribute
      // (mirrors the native merges); sym.moved above stays conservative.
      if (!this.blockDefinitelyReturns(arm.body)) {
        for (const sym of before.keys()) {
          precise.set(sym, (precise.get(sym) ?? false) || (afterArm.get(sym) ?? false));
        }
      }
    }
    for (const [sym, moved] of merged) sym.moved = moved;
    stmt.movedAfter = [...precise.entries()].filter(([, m]) => m).map(([sym]) => sym.name);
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
      const savedExpect = this.expectType;
      this.expectType = place.type;
      const result = this.inferFull(stmt.value, true);
      this.expectType = savedExpect;
      if (result.type === "void") err("Cannot assign a void value", stmt.value.line, stmt.value.column, "KRY3014");
      this.requireAssignable(result.type, place.type, stmt.value, "assignment target");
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
    if (stmt.operator === "%=" && !((place.type === "i64" || isRefinedInt(place.type)) && (rhs === "i64" || isRefinedInt(rhs)))) {
      err("Operator '%=' requires i64 operands", stmt.line, stmt.column, "KRY3002");
    }
    if ((stmt.operator === "/=" || stmt.operator === "%=") && stmt.value.kind === "number" && stmt.value.value === 0) {
      err("Division by zero", stmt.value.line, stmt.value.column, "KRY3005");
    }
    const result: ResolvedType = place.type === "f64" || rhs === "f64" ? "f64" : "i64";
    if (!this.isAssignableType(result, place.type)) {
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
      case "methodCall": return this.inferMethodCall(expr);
      case "index": return this.inferIndex(expr, moveRoot);
      case "arrayLiteral": return this.inferArrayLiteral(expr);
      case "spawn": return this.inferSpawn(expr);
      case "chanCreate": {
        if (this.profile === "minimal") {
          err("chan<T>() is not part of the minimal runtime profile (rebuild with --runtime standard)", expr.line, expr.column, "KRY3101");
        }
        this.requireCaps(["thread"], expr.line, expr.column, "'chan<T>()'");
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
    if (!field) {
      const hint = this.methodHintForStruct(info.name, expr.name);
      err(`Struct ${info.name} has no field '${expr.name}'${hint}`, expr.line, expr.column, "KRY3022");
    }
    // Template bodies may move param-typed fields: whether T is
    // Copy is decided when the concrete clone is checked.
    if (moveRoot && !this.isCopyType(field.type) && !typeContainsParam(field.type)) {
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
    if (moveRoot && !this.isCopyType(elem) && !typeContainsParam(elem)) {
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
      else if (!this.isAssignableType(r.type, elem)) {
        err(`Array literal elements must all have the same type (first element is ${typeDisplay(elem)}, this one is ${typeDisplay(r.type)})`, el.line, el.column, "KRY3004");
      } else {
        this.checkRefinementLiteral(elem, el);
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
    const parsed = this.parseGenericWritten(expr.typeName);
    const templateName = parsed?.base ?? expr.typeName;
    const tmpl = this.genericTemplates.get(templateName);
    if (tmpl) {
      const provided = new Map<string, Expr>();
      for (const f of expr.fields) {
        if (provided.has(f.name)) err(`Duplicate field '${f.name}' in struct literal`, f.line, f.column, "KRY3023");
        provided.set(f.name, f.value);
        if (!tmpl.fields.some((df) => df.name === f.name)) {
          err(`Struct ${templateName} has no field '${f.name}'`, f.line, f.column, "KRY3022");
        }
      }
      for (const df of tmpl.fields) {
        if (!provided.has(df.name)) err(`Missing field '${df.name}' in struct literal for ${templateName}`, expr.line, expr.column, "KRY3023");
      }
      let subst: Map<string, ResolvedType>;
      let info: StructInfo;
      if (parsed) {
        if (parsed.args.length !== tmpl.typeParams.length) {
          err(`Type '${templateName}' expects ${tmpl.typeParams.length} type argument(s), got ${parsed.args.length}`, expr.line, expr.column, "KRY3004");
        }
        const argTypes = parsed.args.map((a) => this.resolveType({ name: a, line: expr.line, column: expr.column }, "let"));
        subst = new Map(tmpl.typeParams.map((tp, i) => [tp, argTypes[i]]));
        info = this.synthStructInfo(templateName, argTypes, expr.line, expr.column);
        expr.typeArgs = argTypes;
        for (const f of expr.fields) {
          const declared = info.fields.find((df) => df.name === f.name)!;
          const saved = this.expectType;
          this.expectType = declared.type;
          const actual = this.infer(f.value, true);
          this.expectType = saved;
          this.requireAssignable(actual, declared.type, f.value, `field '${f.name}'`);
        }
      } else {
        // Infer type arguments from field values, left to right
        // (later fields can use bindings from earlier ones, and
        // none()/err() fields see an already-bound expected type).
        const envP = new Map(tmpl.typeParams.map((tp) => [tp, `param:${tp}`]));
        subst = new Map();
        const actuals = new Map<string, ResolvedType>();
        for (const f of expr.fields) {
          const df = tmpl.fields.find((x) => x.name === f.name)!;
          const pattern = this.resolveType(df.type, "field", envP);
          const expected = this.substituteType(pattern, subst, f.value.line, f.value.column);
          const saved = this.expectType;
          this.expectType = typeContainsParam(expected) ? undefined : expected;
          const actual = this.infer(f.value, true);
          this.expectType = saved;
          actuals.set(f.name, actual);
          this.unify(pattern, actual, subst, f.value.line, f.value.column, `field '${f.name}' of ${templateName}`);
        }
        for (const tp of tmpl.typeParams) {
          if (!subst.has(tp)) {
            err(`Cannot infer type parameter '${tp}' of '${templateName}' from the literal; write ${templateName}<...> explicitly`, expr.line, expr.column, "KRY3004");
          }
        }
        const argTypes = tmpl.typeParams.map((tp) => subst.get(tp)!);
        info = this.synthStructInfo(templateName, argTypes, expr.line, expr.column);
        expr.typeArgs = argTypes;
        for (const f of expr.fields) {
          const declared = info.fields.find((df) => df.name === f.name)!;
          this.requireAssignable(actuals.get(f.name)!, declared.type, f.value, `field '${f.name}'`);
        }
      }
      expr.typeName = info.name;
      return { type: `struct:${info.name}`, borrows: [] };
    }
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
      const saved = this.expectType;
      this.expectType = declared.type;
      const actual = this.infer(f.value, true);
      this.expectType = saved;
      this.requireAssignable(actual, declared.type, f.value, `field '${f.name}'`);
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
    if (typeContainsParam(l) || typeContainsParam(r)) {
      err(`Operator '${op}' cannot be applied to a type-parameter value (${typeDisplay(typeContainsParam(l) ? l : r)}) in generic code; type parameters support no operators`, expr.line, expr.column, "KRY3002");
    }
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
    if (op === "%" && !((l === "i64" || isRefinedInt(l)) && (r === "i64" || isRefinedInt(r)))) {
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
    if (sig.returnType !== "void" && !typeContainsParam(sig.returnType)) {
      err(`Spawned function '${expr.name}' must return void; send its result back over a channel`, expr.line, expr.column, "KRY3030");
    }
    if (expr.args.length !== sig.params.length) {
      err(`Function '${expr.name}' expects ${sig.params.length} argument(s), got ${expr.args.length}`, expr.line, expr.column, "KRY3007");
    }
    this.requireCaps(["thread", ...(this.effectiveCaps.get(sig.name) ?? [])], expr.line, expr.column, `spawn '${expr.name}'`);
    const allBorrows: BorrowRecord[] = [];
    const subst = new Map<string, ResolvedType>();
    // none() arguments last, as in inferCall (expected-type inference).
    const spawnOrder = expr.args.map((_, i) => i).sort((x, y) => {
      const dx = expr.args[x].kind === "call" && expr.args[x].callee === "none" ? 1 : 0;
      const dy = expr.args[y].kind === "call" && expr.args[y].callee === "none" ? 1 : 0;
      return dx - dy;
    });
    for (const i of spawnOrder) {
      const pattern = sig.params[i].type;
      const expected0 = this.substituteType(pattern, subst, expr.args[i].line, expr.args[i].column);
      const saved = this.expectType;
      this.expectType = typeContainsParam(expected0) ? undefined : expected0;
      const result = this.inferFull(expr.args[i], true);
      this.expectType = saved;
      if (isReferenceType(result.type)) {
        err(
          `Cannot pass ${typeDisplay(result.type)} to spawned task '${expr.name}': borrowed data may not cross threads; pass an owned value instead (a channel endpoint is transferred by value)`,
          expr.args[i].line, expr.args[i].column, "KRY4014",
        );
      }
      if (sig.typeParams.length > 0) {
        this.unify(pattern, result.type, subst, expr.args[i].line, expr.args[i].column, `parameter '${sig.params[i].name}' of '${expr.name}'`);
      } else {
        this.requireAssignable(result.type, pattern, expr.args[i], `parameter '${sig.params[i].name}' of '${expr.name}'`);
      }
      allBorrows.push(...result.borrows);
    }
    if (sig.typeParams.length > 0) {
      for (const tp of sig.typeParams) {
        if (!subst.has(tp)) err(`Cannot infer type parameter '${tp}' of '${expr.name}' from the arguments`, expr.line, expr.column, "KRY3004");
      }
      const typeArgs = sig.typeParams.map((tp) => subst.get(tp)!);
      expr.typeArgs = typeArgs;
      const ret = this.substituteType(sig.returnType, subst, expr.line, expr.column);
      if (ret !== "void") {
        err(`Spawned function '${expr.name}' must return void; send its result back over a channel`, expr.line, expr.column, "KRY3030");
      }
      if (!typeArgs.some((a) => typeContainsParam(a))) {
        expr.name = this.materializeGeneric(sig, subst, expr.line, expr.column);
      }
    }
    // Arguments are snapshotted (transferred) at spawn time; no borrow
    // extends into the task.
    for (const rec of allBorrows) this.releaseRecord(rec);
    return { type: "task", borrows: [] };
  }

  /** Rewrite a methodCall node in place into a plain call node. */
  private rewriteToCall(expr: Extract<Expr, { kind: "methodCall" }>, callee: string, args: Expr[]): Extract<Expr, { kind: "call" }> {
    const call = expr as unknown as Extract<Expr, { kind: "call" }>;
    call.kind = "call";
    call.callee = callee;
    call.args = args;
    delete (call as { receiver?: unknown }).receiver;
    delete (call as { name?: unknown }).name;
    return call;
  }

  /** Template/base name for a resolved struct type's raw name:
   *  `Pair<i64>` -> `Pair`, synthesized concrete `Pair__i64` -> `Pair`. */
  private templateNameOf(raw: string): string {
    const parsed = this.parseGenericWritten(raw);
    if (parsed && parsed.args.length > 0) return parsed.base;
    if (this.genericTemplates.has(raw)) return raw;
    let best: string | undefined;
    for (const tpl of this.genericTemplates.keys()) {
      if (raw.startsWith(`${tpl}__`) && (!best || tpl.length > best.length)) best = tpl;
    }
    return best ?? raw;
  }

  private methodHint(typeName: string): string {
    const names = [...(this.methods.get(typeName)?.keys() ?? [])];
    return names.length ? ` (available methods: ${names.join(", ")})` : "";
  }

  private methodHintForStruct(structName: string, method: string): string {
    const tpl = this.templateNameOf(structName);
    return this.methods.get(tpl)?.has(method) ? ` (there is a method '${method}' — call it as a.${method}(...))` : "";
  }

  /** Resolve an instance method by receiver type (Stage 6b): struct/
   *  enum impl methods, built-in array methods, string methods. */
  private resolveInstanceMethod(recvType: ResolvedType, name: string, line: number, column: number): { fnName: string; receiverKind: ReceiverKind } {
    const base = underlyingType(recvType);
    if (base.startsWith("struct:") || base.startsWith("enum:")) {
      const raw = base.slice(base.indexOf(":") + 1);
      const tpl = this.templateNameOf(raw);
      const info = this.methods.get(tpl)?.get(name);
      if (info) return info;
      err(`Type ${typeDisplay(recvType)} has no method '${name}'${this.methodHint(tpl)}`, line, column, "KRY3022");
    }
    if (base.startsWith("arr:")) {
      if (typeContainsParam(base)) {
        err(`Array methods are not available on ${typeDisplay(recvType)} inside generic code (the element type is a type parameter); use len(a) for the length`, line, column, "KRY3002");
      }
      const found = this.ensureArrayMethod(base, name, line, column);
      if (found) return found;
      err(`Array type ${typeDisplay(recvType)} has no method '${name}' (available: ${ARRAY_METHOD_NAMES.join(", ")})`, line, column, "KRY3022");
    }
    if (base === "string") {
      const found = this.ensureStringMethod(name, line, column);
      if (found) return found;
      err(`String has no method '${name}' (available: ${STRING_METHOD_NAMES.join(", ")}; see also len(s), chars(s), slice(s, ...))`, line, column, "KRY3022");
    }
    if (base.startsWith("param:")) {
      err(`Type parameter ${typeDisplay(recvType)} has no methods`, line, column, "KRY3002");
    }
    err(`Type ${typeDisplay(recvType)} has no method '${name}'`, line, column, "KRY3022");
  }

  /**
   * Resolve and desugar a method call `receiver.name(args)` (Stage 6b)
   * by rewriting the node in place to a plain call of the mangled
   * method function with the receiver inserted as argument 0 (moved,
   * dereferenced, or borrowed per receiver kind) — so the
   * interpreter, KIR, and backends never see method calls.
   *
   * Place receivers (variable/field/index/*ref) are typed through
   * placeInfo (no inference side effects) and delegated to inferCall.
   * Temporary receivers are inferred once and checked by hand:
   * value receivers always work; shared/mutable receivers work when
   * the temporary already is a reference (enabling chains like
   * `p.inc().inc()`); borrowing a plain temporary is rejected.
   */
  private inferMethodCall(expr: Extract<Expr, { kind: "methodCall" }>): InferResult {
    const { receiver, name } = expr;
    // Associated function: `TypeName.method(...)`.
    if (receiver.kind === "variable" && !this.lookup(receiver.name) &&
        (this.structs.has(receiver.name) || this.genericTemplates.has(receiver.name) || this.enums.has(receiver.name))) {
      const info = this.methods.get(receiver.name)?.get(name);
      if (!info) err(`Type '${receiver.name}' has no associated function '${name}'${this.methodHint(receiver.name)}`, expr.line, expr.column, "KRY3022");
      if (info.receiverKind !== "assoc") {
        err(`'${name}' is an instance method of '${receiver.name}' and needs a receiver value — call it as <value>.${name}(...)`, expr.line, expr.column, "KRY3022");
      }
      return this.inferCall(this.rewriteToCall(expr, info.fnName, expr.args));
    }
    // Enum variant receiver: `Color.Blue.is_red()` — a field expression
    // on an enum type name denotes a (Copy) enum value, not a place.
    if (receiver.kind === "field" && receiver.object.kind === "variable" && !this.lookup(receiver.object.name) && this.enums.has(receiver.object.name)) {
      const info = this.enums.get(receiver.object.name)!;
      if (!info.variants.includes(receiver.name)) err(`Unknown variant '${receiver.name}' of enum ${info.name}`, receiver.line, receiver.column, "KRY3025");
      const resolved = this.resolveInstanceMethod(`enum:${info.name}`, name, expr.line, expr.column);
      return this.inferMethodCallTemp(expr, { type: `enum:${info.name}`, borrows: [] }, resolved);
    }
    const isPlace = receiver.kind === "variable" || receiver.kind === "field" || receiver.kind === "index" ||
      (receiver.kind === "unary" && receiver.operator === "*");
    if (isPlace) {
      const place = this.placeInfo(receiver, "KRY3001");
      const resolved = this.resolveInstanceMethod(place.type, name, expr.line, expr.column);
      const ref = refInfo(place.type);
      const derefRecv: Expr = { kind: "unary", operator: "*", operand: receiver, line: expr.line, column: expr.column };
      let arg0: Expr = receiver;
      if (resolved.receiverKind === "value") {
        if (ref && receiver.kind !== "unary") arg0 = derefRecv;
      } else if (resolved.receiverKind === "shared") {
        if (ref) { if (ref.mutable) arg0 = { kind: "reference", mutable: false, operand: derefRecv, line: expr.line, column: expr.column }; }
        else arg0 = { kind: "reference", mutable: false, operand: receiver, line: expr.line, column: expr.column };
      } else if (resolved.receiverKind === "mut") {
        if (ref && !ref.mutable) err(`Cannot call mutable method '${name}' through a shared reference`, expr.line, expr.column, "KRY4007");
        if (ref) arg0 = { kind: "reference", mutable: true, operand: derefRecv, line: expr.line, column: expr.column };
        else arg0 = { kind: "reference", mutable: true, operand: receiver, line: expr.line, column: expr.column };
      } else {
        err(`'${name}' is an associated function of ${typeDisplay(place.type)} and cannot be called on a value`, expr.line, expr.column, "KRY3022");
      }
      return this.inferCall(this.rewriteToCall(expr, resolved.fnName, [arg0, ...expr.args]));
    }
    // Temporary receiver: infer once, then check the call by hand.
    const recvResult = this.inferFull(receiver, false);
    const resolved = this.resolveInstanceMethod(recvResult.type, name, expr.line, expr.column);
    return this.inferMethodCallTemp(expr, recvResult, resolved);
  }

  /** Hand-checked method call on a temporary receiver (see
   *  inferMethodCall): the receiver was already inferred exactly
   *  once; unify/assign it against the method's receiver parameter
   *  (auto-dereferencing references), infer the remaining arguments
   *  like inferCall, and rewrite the node to a plain call. */
  private inferMethodCallTemp(
    expr: Extract<Expr, { kind: "methodCall" }>,
    recvResult: InferResult,
    resolved: { fnName: string; receiverKind: ReceiverKind },
  ): InferResult {
    const { receiver, name } = expr;
    const sig = this.functions.get(resolved.fnName)!;
    const ref = refInfo(recvResult.type);
    let adjusted: ResolvedType = recvResult.type;
    let arg0: Expr = receiver;
    if (resolved.receiverKind === "value") {
      if (ref && !this.isCopyType(ref.inner)) err("Cannot move a value out of a dereference", expr.line, expr.column, "KRY4011");
      if (ref) { adjusted = ref.inner; arg0 = { kind: "unary", operator: "*", operand: receiver, line: expr.line, column: expr.column }; }
    } else if (resolved.receiverKind === "shared") {
      if (!ref) err(`Cannot borrow a temporary value to call method '${name}'; bind it to a variable first (let x = ...; x.${name}(...))`, expr.line, expr.column, "KRY4013");
      adjusted = `&${ref.inner}`;
      if (ref.mutable) arg0 = { kind: "reference", mutable: false, operand: { kind: "unary", operator: "*", operand: receiver, line: expr.line, column: expr.column }, line: expr.line, column: expr.column };
    } else if (resolved.receiverKind === "mut") {
      if (ref && !ref.mutable) err(`Cannot call mutable method '${name}' through a shared reference`, expr.line, expr.column, "KRY4007");
      if (!ref) err(`Cannot borrow a temporary value mutably to call method '${name}'; bind it to a variable first (let x = ...; x.${name}(...))`, expr.line, expr.column, "KRY4013");
    } else {
      err(`'${name}' is an associated function and cannot be called on a value`, expr.line, expr.column, "KRY3022");
    }
    if (expr.args.length + 1 !== sig.params.length) {
      err(`Method '${name}' expects ${sig.params.length - 1} argument(s) (plus the receiver), got ${expr.args.length}`, expr.line, expr.column, "KRY3007");
    }
    this.requireCaps(this.effectiveCaps.get(sig.name) ?? [], expr.line, expr.column, `call to method '${name}'`);
    const allBorrows: BorrowRecord[] = [...recvResult.borrows];
    let ret: ResolvedType;
    if (sig.typeParams.length > 0) {
      const subst = new Map<string, ResolvedType>();
      this.unify(sig.params[0].type, adjusted, subst, expr.line, expr.column, `receiver of method '${name}'`);
      for (let i = 0; i < expr.args.length; i++) {
        const pattern = sig.params[i + 1].type;
        const expected0 = this.substituteType(pattern, subst, expr.args[i].line, expr.args[i].column);
        const saved = this.expectType;
        this.expectType = typeContainsParam(expected0) ? undefined : expected0;
        const result = this.inferFull(expr.args[i], true);
        this.expectType = saved;
        this.unify(pattern, result.type, subst, expr.args[i].line, expr.args[i].column, `parameter '${sig.params[i + 1].name}' of method '${name}'`);
        allBorrows.push(...result.borrows);
      }
      for (const tp of sig.typeParams) {
        if (!subst.has(tp)) err(`Cannot infer type parameter '${tp}' of method '${name}' from the receiver and arguments`, expr.line, expr.column, "KRY3004");
      }
      const typeArgs = sig.typeParams.map((tp) => subst.get(tp)!);
      ret = this.substituteType(sig.returnType, subst, expr.line, expr.column);
      const call = this.rewriteToCall(expr, sig.name, [arg0, ...expr.args]);
      call.typeArgs = typeArgs;
      if (!typeArgs.some((a) => typeContainsParam(a))) {
        call.callee = this.materializeGeneric(sig, subst, expr.line, expr.column);
      }
    } else {
      this.requireAssignable(adjusted, sig.params[0].type, receiver, `receiver of method '${name}'`);
      for (let i = 0; i < expr.args.length; i++) {
        const saved = this.expectType;
        this.expectType = sig.params[i + 1].type;
        const result = this.inferFull(expr.args[i], true);
        this.expectType = saved;
        this.requireAssignable(result.type, sig.params[i + 1].type, expr.args[i], `parameter '${sig.params[i + 1].name}'`);
        allBorrows.push(...result.borrows);
      }
      ret = sig.returnType;
      this.rewriteToCall(expr, sig.name, [arg0, ...expr.args]);
    }
    if (isReferenceType(ret)) return { type: ret, borrows: allBorrows };
    for (const rec of allBorrows) this.releaseRecord(rec);
    return { type: ret, borrows: [] };
  }

  /** Ensure a concrete clone implementing array method `name` for
   *  `[elem; n]` exists (Stage 6b): synthesized once per
   *  (method, elem, length), registered, and reused. */
  private ensureArrayMethod(arrType: ResolvedType, name: string, line: number, column: number): { fnName: string; receiverKind: ReceiverKind } | null {
    const spec = ARRAY_METHODS[name];
    if (!spec) return null;
    const elem = arrayElemType(arrType);
    const n = arrayLenOf(arrType);
    const bad = (want: string): never =>
      err(`Method '${name}' requires ${want}, but this array's element type is ${typeDisplay(elem)}`, line, column, "KRY3002");
    if (spec.needs === "eq" && !(elem === "string" || elem === "bool" || elem.startsWith("enum:") || isNumeric(elem))) {
      bad("an equality-comparable element type (i64, f64, bool, string, or enum)");
    }
    if (spec.needs === "copy" && !this.isCopyType(elem)) {
      bad("a Copy element type (i64, f64, bool, enum, or a struct of those) — elements cannot be moved out of an array");
    }
    if (spec.needs === "num" && elem !== "i64" && elem !== "f64") {
      bad("an i64 or f64 element type");
    }
    if (spec.needs === "string" && elem !== "string") {
      bad("a [string; N] array for join(sep)");
    }
    const fnName = `__arr_${name}_${this.mangleType(elem)}_${n}`;
    if (!this.program.functions.some((f) => f.name === fnName)) {
      this.program.functions.push(this.buildArrayMethodClone(name, spec.kind, elem, n, fnName, line, column));
    }
    if (!this.functions.has(fnName)) {
      this.registerFunction(this.program.functions.find((f) => f.name === fnName)!);
    }
    return { fnName, receiverKind: spec.kind };
  }

  /** Built-in string methods (Stage 6b): len(), is_empty() as clones
   *  delegating to the len() built-in. */
  private ensureStringMethod(name: string, line: number, column: number): { fnName: string; receiverKind: ReceiverKind } | null {
    if (name !== "len" && name !== "is_empty") return null;
    const fnName = `__str_${name}`;
    if (!this.program.functions.some((f) => f.name === fnName)) {
      const derefS: Expr = { kind: "unary", operator: "*", operand: { kind: "variable", name: "s", line, column }, line, column };
      const lenCall: Expr = { kind: "call", callee: "len", args: [derefS], line, column };
      const body: Statement[] = name === "len"
        ? [{ kind: "return", value: lenCall, line, column }]
        : [{ kind: "return", value: { kind: "binary", operator: "==", left: lenCall, right: { kind: "number", value: 0, raw: "0", isFloat: false, line, column }, line, column }, line, column }];
      this.program.functions.push({
        name: fnName,
        params: [{ name: "s", type: { name: "&string", line, column }, line, column }],
        returnType: { name: name === "len" ? "i64" : "bool", line, column },
        body, line, column,
      });
    }
    if (!this.functions.has(fnName)) {
      this.registerFunction(this.program.functions.find((f) => f.name === fnName)!);
    }
    return { fnName, receiverKind: "shared" };
  }

  /** Build the concrete clone declaration for an array method. The
   *  body is plain Krypton AST over the receiver parameter `a`
   *  (shared/mutable borrow per receiver kind); clones are executed
   *  by the ordinary engines (Option values are built as struct
   *  literals, never via constructor calls). */
  private buildArrayMethodClone(
    name: string,
    kind: "shared" | "mut",
    elem: ResolvedType,
    n: number,
    fnName: string,
    line: number,
    column: number,
  ): FunctionDecl {
    type BinOp = Extract<Expr, { kind: "binary" }>["operator"];
    const V = (nm: string): Expr => ({ kind: "variable", name: nm, line, column });
    const Num = (v: number): Expr => ({ kind: "number", value: v, raw: String(v), isFloat: false, line, column });
    const Bool = (v: boolean): Expr => ({ kind: "bool", value: v, line, column });
    const Bin = (operator: BinOp, l: Expr, r: Expr): Expr => ({ kind: "binary", operator, left: l, right: r, line, column });
    const Idx = (o: Expr, i: Expr): Expr => ({ kind: "index", object: o, index: i, line, column });
    const Ret = (value: Expr): Statement => ({ kind: "return", value, line, column });
    const Let = (nm: string, type: string, value: Expr): Statement =>
      ({ kind: "declaration", name: nm, declaredType: { name: type, line, column }, mutable: true, value, line, column });
    const Set = (target: Expr, value: Expr): Statement => ({ kind: "assignment", target, operator: "=", value, line, column });
    const IncI = (): Statement => Set(V("i"), Bin("+", V("i"), Num(1)));
    const While = (condition: Expr, body: Statement[]): Statement => ({ kind: "while", condition, body, line, column });
    const If = (condition: Expr, thenBranch: Statement[]): Statement => ({ kind: "if", condition, thenBranch, line, column });
    const Loop = (body: (i: Expr) => Statement[], varName = "i"): Statement[] =>
      [Let(varName, "i64", Num(0)), While(Bin("<", V(varName), Num(n)), [...body(V(varName)), Set(V(varName), Bin("+", V(varName), Num(1)))])];
    const arrRes: ResolvedType = `arr:${elem}:${n}`;
    const elemW = this.writtenOf(elem);
    const arrW = this.writtenOf(arrRes);
    const isOptionRet = name === "first" || name === "last" || name === "min" || name === "max";
    const optionName = isOptionRet ? this.synthStructInfo("Option", [elem], line, column).name : "";
    const Some = (value: Expr): Expr => ({
      kind: "structLiteral", typeName: optionName, line, column,
      fields: [{ name: "tag", value: Num(1), line, column }, { name: "value", value, line, column }],
    });
    const NoneLit = (): Expr => ({
      kind: "structLiteral", typeName: optionName, line, column,
      fields: [{ name: "tag", value: Num(0), line, column }, { name: "value", value: this.dummyExprFor(elem, line, column), line, column }],
    });
    const dummies = (): Expr => ({
      kind: "arrayLiteral", line, column,
      elements: Array.from({ length: n }, () => this.dummyExprFor(elem, line, column)),
    });
    const eqX = (i: Expr): Expr => Bin("==", Idx(V("a"), i), V("x"));
    let body: Statement[];
    switch (name) {
      case "len": body = [Ret(Num(n))]; break;
      case "is_empty": body = [Ret(Bin("==", Num(n), Num(0)))]; break;
      case "contains": body = [...Loop((i) => [If(eqX(i), [Ret(Bool(true))])]), Ret(Bool(false))]; break;
      case "index_of": body = [...Loop((i) => [If(eqX(i), [Ret(V("i"))])]), Ret(Num(-1))]; break;
      case "count": body = [Let("c", "i64", Num(0)), ...Loop((i) => [If(eqX(i), [Set(V("c"), Bin("+", V("c"), Num(1)))])]), Ret(V("c"))]; break;
      case "first": body = [If(Bin("==", Num(n), Num(0)), [Ret(NoneLit())]), Ret(Some(Idx(V("a"), Num(0))))]; break;
      case "last": body = [If(Bin("==", Num(n), Num(0)), [Ret(NoneLit())]), Ret(Some(Idx(V("a"), Num(n - 1))))]; break;
      case "sum": body = [
        Let("t", elemW, elem === "f64" ? { kind: "number", value: 0, raw: "0.0", isFloat: true, line, column } : Num(0)),
        ...Loop((i) => [Set(V("t"), Bin("+", V("t"), Idx(V("a"), i)))]),
        Ret(V("t")),
      ]; break;
      case "min": case "max": {
        const cmp: BinOp = name === "min" ? "<" : ">";
        body = [
          If(Bin("==", Num(n), Num(0)), [Ret(NoneLit())]),
          Let("b", elemW, Idx(V("a"), Num(0))),
          Let("i", "i64", Num(1)),
          While(Bin("<", V("i"), Num(n)), [
            If(Bin(cmp, Idx(V("a"), V("i")), V("b")), [Set(V("b"), Idx(V("a"), V("i")))]),
            IncI(),
          ]),
          Ret(Some(V("b"))),
        ];
        break;
      }
      case "reverse": body = [
        Let("r", arrW, dummies()),
        ...Loop((i) => [Set(Idx(V("r"), i), Idx(V("a"), Bin("-", Num(n - 1), i)))]),
        Ret(V("r")),
      ]; break;
      case "join": body = [
        Let("r", "string", { kind: "string", value: "", line, column }),
        ...Loop((i) => [
          If(Bin("!=", i, Num(0)), [Set(V("r"), Bin("+", V("r"), V("sep")))]),
          Set(V("r"), Bin("+", V("r"), Idx(V("a"), i))),
        ]),
        Ret(V("r")),
      ]; break;
      case "fill": body = Loop((i) => [Set(Idx(V("a"), i), V("x"))]); break;
      case "swap": body = [
        Let("t", elemW, Idx(V("a"), V("i"))),
        Set(Idx(V("a"), V("i")), Idx(V("a"), V("j"))),
        Set(Idx(V("a"), V("j")), V("t")),
      ]; break;
      case "sort": body = [
        Let("i", "i64", Num(0)),
        While(Bin("<", V("i"), Num(n)), [
          Let("m", "i64", V("i")),
          Let("j", "i64", Bin("+", V("i"), Num(1))),
          While(Bin("<", V("j"), Num(n)), [
            If(Bin("<", Idx(V("a"), V("j")), Idx(V("a"), V("m"))), [Set(V("m"), V("j"))]),
            Set(V("j"), Bin("+", V("j"), Num(1))),
          ]),
          If(Bin("!=", V("m"), V("i")), [
            Let("t", elemW, Idx(V("a"), V("i"))),
            Set(Idx(V("a"), V("i")), Idx(V("a"), V("m"))),
            Set(Idx(V("a"), V("m")), V("t")),
          ]),
          IncI(),
        ]),
      ]; break;
      case "rotate": body = [
        If(Bin("==", Num(n), Num(0)), [{ kind: "return", line, column }]),
        Let("shift", "i64", Bin("%", Bin("+", Bin("%", V("k"), Num(n)), Num(n)), Num(n))),
        Let("t", arrW, dummies()),
        ...Loop((i) => [Set(Idx(V("t"), i), Idx(V("a"), i))]),
        ...Loop((j) => [Set(Idx(V("a"), j), Idx(V("t"), Bin("%", Bin("+", j, V("shift")), Num(n))))], "j"),
      ]; break;
      default: body = [Ret(Num(0))]; break;
    }
    const P = (nm: string, type: string): FunctionDecl["params"][number] => ({ name: nm, type: { name: type, line, column }, line, column });
    const params: FunctionDecl["params"] = [P("a", kind === "mut" ? `&mut ${arrW}` : `&${arrW}`)];
    if (name === "contains" || name === "index_of" || name === "count" || name === "fill") params.push(P("x", elemW));
    if (name === "swap") params.push(P("i", "i64"), P("j", "i64"));
    if (name === "join") params.push(P("sep", "string"));
    if (name === "rotate") params.push(P("k", "i64"));
    const retName =
      name === "len" || name === "index_of" || name === "count" ? "i64" :
      name === "is_empty" || name === "contains" ? "bool" :
      name === "join" ? "string" :
      name === "reverse" ? arrW :
      name === "sum" ? elemW :
      isOptionRet ? optionName : "void";
    return { name: fnName, params, returnType: { name: retName, line, column }, body, line, column };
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

    // Capability enforcement (Stage 4): the callee's effective
    // (transitive) capabilities must fit the caller's declaration
    // (when it has a needs clause) and the granted profile.
    this.requireCaps(this.effectiveCaps.get(sig.name) ?? [], expr.line, expr.column, `call to '${expr.callee}'`);

    if (sig.typeParams.length > 0) {
      const subst = new Map<string, ResolvedType>();
      const argResults: InferResult[] = new Array(expr.args.length);
      // Direct none() arguments are inferred last: their payload
      // type comes from the expected Option<T>, which other
      // arguments may need to bind first (getOr(none(), 9)).
      const order = expr.args.map((_, i) => i).sort((x, y) => {
        const dx = expr.args[x].kind === "call" && expr.args[x].callee === "none" ? 1 : 0;
        const dy = expr.args[y].kind === "call" && expr.args[y].callee === "none" ? 1 : 0;
        return dx - dy;
      });
      for (const i of order) {
        const pattern = sig.params[i].type;
        const expected0 = this.substituteType(pattern, subst, expr.args[i].line, expr.args[i].column);
        const saved = this.expectType;
        this.expectType = typeContainsParam(expected0) ? undefined : expected0;
        const result = this.inferFull(expr.args[i], true);
        this.expectType = saved;
        this.unify(pattern, result.type, subst, expr.args[i].line, expr.args[i].column, `parameter '${sig.params[i].name}' of '${expr.callee}'`);
        argResults[i] = result;
      }
      for (const tp of sig.typeParams) {
        if (!subst.has(tp)) {
          err(`Cannot infer type parameter '${tp}' of '${expr.callee}' from the arguments`, expr.line, expr.column, "KRY3004");
        }
      }
      const typeArgs = sig.typeParams.map((tp) => subst.get(tp)!);
      expr.typeArgs = typeArgs;
      const ret = this.substituteType(sig.returnType, subst, expr.line, expr.column);
      const allBorrows = argResults.flatMap((r) => r.borrows);
      if (!typeArgs.some((a) => typeContainsParam(a))) {
        expr.callee = this.materializeGeneric(sig, subst, expr.line, expr.column);
      }
      if (isReferenceType(ret)) return { type: ret, borrows: allBorrows };
      for (const rec of allBorrows) this.releaseRecord(rec);
      return { type: ret, borrows: [] };
    }

    const argResults: InferResult[] = [];
    for (let i = 0; i < expr.args.length; i++) {
      const saved = this.expectType;
      this.expectType = sig.params[i].type;
      const result = this.inferFull(expr.args[i], true);
      this.expectType = saved;
      this.requireAssignable(result.type, sig.params[i].type, expr.args[i], `parameter '${sig.params[i].name}'`);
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
    if (name === "sha256") this.requireCaps(["hash"], expr.line, expr.column, "'sha256'");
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
    if (name === "send" || name === "recv" || name === "join" || name === "dup") {
      this.requireCaps(["thread"], expr.line, expr.column, `'${name}'`);
    }
    if (name === "send") {
      // The channel handle is borrowed; the sent value is transferred
      // (moved) into the channel, which becomes its owner. Sending a
      // non-Copy variable therefore consumes it, exactly like passing
      // it to a function by value.
      const chType = this.infer(expr.args[0], false);
      const elem = chType.startsWith("chan:") ? chType.slice(5) : null;
      const val = this.inferFull(expr.args[1], true);
      if (!elem || val.type !== elem) {
        err(`Built-in 'send' expects send(chan<T>, a value of type T), got ${typeDisplay(chType)}, ${typeDisplay(val.type)}`, expr.line, expr.column, "KRY3004");
      }
      for (const rec of val.borrows) this.releaseRecord(rec);
      return "void";
    }
    if (name === "drop") {
      // Deterministic destruction (Stage 3): drop(x) consumes x and
      // destroys its heap resources exactly once, here, rather than at
      // scope exit. Only owning (non-Copy, non-reference) values can
      // be dropped; Copy values and borrows own nothing.
      const r = this.inferFull(expr.args[0], true);
      if (typeContainsParam(r.type)) {
        err(`Cannot drop a value of type parameter ${typeDisplay(r.type)} in generic code: its ownership is unknown at the definition site`, expr.args[0].line, expr.args[0].column, "KRY4015");
      }
      if (r.type === "void" || isReferenceType(r.type) || this.isCopyType(r.type)) {
        err(`Cannot drop a value of type ${typeDisplay(r.type)}: drop requires an owning value (a string, or a struct/array containing one); Copy values and references own nothing to destroy`, expr.args[0].line, expr.args[0].column, "KRY4015");
      }
      for (const rec of r.borrows) this.releaseRecord(rec);
      return "void";
    }
    // Option/Result constructors and eliminators (Stage 4). some/ok
    // move their payload; none/err take type arguments from the
    // expected-type context (annotation, return type, parameter,
    // field, assignment target). Constructors rewrite to
    // synthesized concrete functions when the instantiation is
    // concrete; inside generic code they stay annotated built-ins
    // until monomorphization rewrites them in the clone.
    if (name === "some" || name === "ok" || name === "err") {
      const r = this.inferFull(expr.args[0], true);
      if (r.type === "void") err(`Built-in '${name}' cannot wrap a void value`, expr.args[0].line, expr.args[0].column, "KRY3004");
      let args: ResolvedType[];
      let ret: ResolvedType;
      if (name === "some") {
        args = [r.type];
        ret = `struct:${this.synthStructInfo("Option", args, expr.line, expr.column).name}`;
      } else {
        const exp = this.expectType;
        const payloads = exp?.startsWith("struct:") ? this.resPayloads.get(exp.slice(7)) : undefined;
        if (!payloads) {
          err(`Cannot infer the ${name === "ok" ? "error" : "value"} type of ${name}(...); annotate the variable, return type, parameter, or field with a Result<T, E> type`, expr.line, expr.column, "KRY3004");
        }
        args = name === "ok" ? [r.type, payloads![1]] : [payloads![0], r.type];
        ret = `struct:${this.synthStructInfo("Result", args, expr.line, expr.column).name}`;
      }
      expr.typeArgs = args;
      if (!args.some((a) => typeContainsParam(a))) {
        expr.callee = this.ensureCtorFn(name, args, expr.line, expr.column);
      }
      for (const rec of r.borrows) this.releaseRecord(rec);
      return ret;
    }
    if (name === "none") {
      const exp = this.expectType;
      const payload = exp?.startsWith("struct:") ? this.optPayloads.get(exp.slice(7)) : undefined;
      if (!payload) {
        err("Cannot infer the payload type of none(); annotate the variable, return type, parameter, or field with an Option<T> type", expr.line, expr.column, "KRY3004");
      }
      expr.typeArgs = [payload!];
      if (!typeContainsParam(payload!)) {
        expr.callee = this.ensureCtorFn("none", [payload!], expr.line, expr.column);
      }
      return exp!;
    }
    if (name === "isSome" || name === "isNone") {
      const t = this.infer(expr.args[0], false);
      if (!t.startsWith("struct:") || !this.optPayloads.has(t.slice(7))) {
        err(`Built-in '${name}' expects an Option<T> value, got ${typeDisplay(t)}`, expr.args[0].line, expr.args[0].column, "KRY3004");
      }
      return "bool";
    }
    if (name === "isOk" || name === "isErr") {
      const t = this.infer(expr.args[0], false);
      if (!t.startsWith("struct:") || !this.resPayloads.has(t.slice(7))) {
        err(`Built-in '${name}' expects a Result<T, E> value, got ${typeDisplay(t)}`, expr.args[0].line, expr.args[0].column, "KRY3004");
      }
      return "bool";
    }
    if (name === "unwrapOr") {
      const x = this.inferFull(expr.args[0], true);
      let payload: ResolvedType | undefined;
      if (x.type.startsWith("struct:")) {
        payload = this.optPayloads.get(x.type.slice(7)) ?? this.resPayloads.get(x.type.slice(7))?.[0];
      }
      if (!payload) {
        err(`Built-in 'unwrapOr' expects an Option<T> or Result<T, E> value, got ${typeDisplay(x.type)}`, expr.args[0].line, expr.args[0].column, "KRY3004");
      }
      const d = this.inferFull(expr.args[1], true);
      if (!this.isAssignableType(d.type, payload!)) {
        err(`Built-in 'unwrapOr' fallback must have the payload type ${typeDisplay(payload!)}, got ${typeDisplay(d.type)}`, expr.args[1].line, expr.args[1].column, "KRY3004");
      }
      for (const rec of [...x.borrows, ...d.borrows]) this.releaseRecord(rec);
      return payload!;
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
      // "send" and "drop" are handled above (they consume an argument).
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
