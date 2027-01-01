import { EnumDecl, Expr, FunctionDecl, Program, ResolvedType, Statement, StructDecl } from "./ast";
import { arrayElemType, arrayLenOf, checkProgram, isArrayType, isMutableRefType, isRefinedInt, refinedBounds, refInfo, underlyingType } from "./semantic";
import { KryptonError } from "./token";
import { assertKirVerified, lowerToKir } from "./kir";
import { emitLLVMFromKir } from "./kirLLVM";

/**
 * LLVM IR emitter for Krypton v0.5.1 (opaque pointers, LLVM 15+).
 *
 * Structs are LLVM named types, unit enums are i64 tags (variant index),
 * references are pointers to the borrowed slot (variables are already
 * address-taken slots), and places (variables, fields, dereferences)
 * are addressed with GEPs so `&x`, `*r`, `p.x`, and writes through
 * `&mut` all share one addressing path.
 */

interface Operand { value: string; type: ResolvedType; }
interface FnSig { params: ResolvedType[]; returnType: ResolvedType; }
/** Variable slot (alloca); `live` = currently owns its value
 *  (Stage 3 deterministic destruction). */
interface Slot { ptr: string; type: ResolvedType; live: boolean }
interface StructInfo { name: string; fields: { name: string; type: ResolvedType }[]; }
interface EnumInfo { name: string; variants: string[]; }

function llType(t: ResolvedType): string {
  if (isRefinedInt(t)) return "i64"; // Stage 4 refinement-lite: storage is i64
  if (t.startsWith("&")) return "ptr";
  if (t.startsWith("enum:")) return "i64";
  if (t.startsWith("struct:")) return `%struct.${t.slice(7)}`;
  if (t.startsWith("arr:")) return `[${arrayLenOf(t)} x ${llType(arrayElemType(t))}]`;
  switch (t) {
    case "i64": return "i64";
    case "f64": return "double";
    case "string": return "%kr_string";
    case "bool": return "i1";
    default: return "void";
  }
}

function resolveRawType(raw: string, structs: Set<string>, enums: Set<string>): ResolvedType {
  const r = refInfo(raw);
  const base = r ? r.inner : raw;
  const arrMatch = /^\[(.+);\s*(\d+)\]$/.exec(base);
  if (arrMatch) {
    const elem = resolveRawType(arrMatch[1], structs, enums);
    return r ? `${r.mutable ? "&mut " : "&"}arr:${elem}:${arrMatch[2]}` : `arr:${elem}:${arrMatch[2]}`;
  }
  const refinedMatch = /^i64\[(-?\d+),\s*(-?\d+)\]$/.exec(base);
  if (refinedMatch) {
    const canon = `i64[${Number(refinedMatch[1])},${Number(refinedMatch[2])}]`;
    return r ? `${r.mutable ? "&mut " : "&"}${canon}` : canon;
  }
  // Stage 4 generic written types (Option<i64>, Pair<string>):
  // resolve to the checker's synthesized instantiation name.
  const genMatch = /^([A-Za-z_][A-Za-z0-9_]*)\<([\s\S]+)\>$/.exec(base);
  if (genMatch && (genMatch[1] === "Option" || genMatch[1] === "Result" || structs.has(genMatch[1]))) {
    const parts: string[] = [];
    let depth = 0;
    let cur = "";
    for (const ch of genMatch[2]) {
      if (ch === "<" || ch === "[" || ch === "(") depth++;
      else if (ch === ">" || ch === "]" || ch === ")") depth--;
      if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
    }
    parts.push(cur);
    const margs = parts.map((a) => resolveRawType(a.trim(), structs, enums));
    const mangled = `${genMatch[1]}__${margs.map((a) => a.replace(/[^A-Za-z0-9]/g, "_")).join("_")}`;
    return r ? `${r.mutable ? "&mut " : "&"}struct:${mangled}` : `struct:${mangled}`;
  }
  let resolved: string;
  if (base === "number") resolved = "i64";
  else if (structs.has(base)) resolved = `struct:${base}`;
  else if (enums.has(base)) resolved = `enum:${base}`;
  else resolved = base;
  return r ? `${r.mutable ? "&mut " : "&"}${resolved}` : resolved;
}

class Builder {
  lines: string[] = ["entry:"];
  currentLabel = "entry";
  dead = false;
  scopes: Map<string, Slot>[] = [new Map()];
  /** Per-scope bound slots in declaration order (parallel to scopes). */
  ownedLists: Slot[][] = [[]];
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

  pushScope(): void { this.scopes.push(new Map()); this.ownedLists.push([]); }
  popScope(): void { this.scopes.pop(); this.ownedLists.pop(); }
  bind(name: string, slot: Slot): void {
    this.scopes[this.scopes.length - 1].set(name, slot);
    this.ownedLists[this.ownedLists.length - 1].push(slot);
  }

  tryLookup(name: string): Slot | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i].get(name);
      if (s) return s;
    }
    return undefined;
  }

  lookup(name: string): Slot {
    const s = this.tryLookup(name);
    if (!s) throw new Error(`internal error: unbound variable ${name} in LLVM emitter`);
    return s;
  }
}

class ModuleGen {
  globals: string[] = [];
  private idCounter = 0;
  private strCounter = 0;
  sigs = new Map<string, FnSig>();
  structs = new Map<string, StructInfo>();
  enums = new Map<string, EnumInfo>();
  /** Which emitted string helpers the program needs (v0.5.1 length-aware strings). */
  strConcatUsed = false;
  strAtUsed = false;
  strSliceUsed = false;
  strCharsUsed = false;
  /** Drop-helper usage recorded while generating function bodies. */
  dropStringUsed = false;
  dropStructUsed = new Set<string>();
  /** Whether any refined-integer conversion emitted a range check. */
  rangeCheckUsed = false;

  nextId(): number { return this.idCounter++; }

  registerTypes(program: Program): void {
    const structNames = new Set(program.structs.map((s) => s.name));
    const enumNames = new Set(program.enums.map((e) => e.name));
    for (const e of program.enums) this.enums.set(e.name, { name: e.name, variants: e.variants.map((v) => v.name) });
    for (const s of program.structs) {
      if (s.typeParams?.length) continue; // Stage 4 template: only concrete instantiations are IR types
      this.structs.set(s.name, {
        name: s.name,
        fields: s.fields.map((f) => ({ name: f.name, type: resolveRawType(f.type.name, structNames, enumNames) })),
      });
    }
    for (const fn of program.functions) {
      if (fn.typeParams?.length) continue; // Stage 4 template: clones are ordinary functions
      this.sigs.set(fn.name, {
        params: fn.params.map((p) => resolveRawType(p.type.name, structNames, enumNames)),
        returnType: resolveRawType(fn.returnType.name, structNames, enumNames),
      });
    }
  }

  stringConstant(value: string): string {
    const name = `@.str${this.strCounter++}`;
    const bytes = new TextEncoder().encode(value);
    const escaped = Array.from(bytes, (b) => `\\${b.toString(16).padStart(2, "0")}`).join("") + "\\00";
    this.globals.push(`${name} = private unnamed_addr constant [${bytes.length + 1} x i8] c"${escaped}"`);
    return name;
  }

  convert(b: Builder, operand: Operand, target: ResolvedType): Operand {
    if (operand.type === target) return operand;
    // Stage 4 refinement-lite: converting into a refined integer
    // type range-checks at run time (aborts, like bounds checks).
    const rb = refinedBounds(target);
    if (rb && (operand.type === "i64" || isRefinedInt(operand.type))) {
      this.rangeCheckUsed = true;
      const out = b.temp();
      b.emit(`  ${out} = call i64 @kr_check_i64_range(i64 ${operand.value}, i64 ${rb[0]}, i64 ${rb[1]})`);
      return { value: out, type: target };
    }
    if (isRefinedInt(operand.type) && target === "i64") return { value: operand.value, type: "i64" };
    if (isRefinedInt(operand.type) && target === "f64") {
      const out = b.temp();
      b.emit(`  ${out} = sitofp i64 ${operand.value} to double`);
      return { value: out, type: "f64" };
    }
    if (operand.type === "i64" && target === "f64") {
      const out = b.temp();
      b.emit(`  ${out} = sitofp i64 ${operand.value} to double`);
      return { value: out, type: target };
    }
    if (operand.type === "f64" && target === "i64") {
      const out = b.temp();
      b.emit(`  ${out} = fptosi double ${operand.value} to i64`);
      return { value: out, type: target };
    }
    return operand;
  }

  load(b: Builder, ptr: string, type: ResolvedType): Operand {
    const out = b.temp();
    b.emit(`  ${out} = load ${llType(type)}, ptr ${ptr}`);
    return { value: out, type };
  }

  store(b: Builder, ptr: string, operand: Operand): void {
    b.emit(`  store ${llType(operand.type)} ${operand.value}, ptr ${ptr}`);
  }

  // ---- place addressing ----

  /** Copy-type test mirroring the checker (for move marking). */
  private llIsCopy(t: ResolvedType, seen = new Set<string>()): boolean {
    if (t.startsWith("param:")) return false;
    if (t === "i64" || t === "f64" || t === "bool" || isRefinedInt(t)) return true;
    if (t.startsWith("enum:")) return true;
    if (t.startsWith("&mut ")) return false;
    if (t.startsWith("&")) return true;
    if (t.startsWith("arr:")) return this.llIsCopy(arrayElemType(t), seen);
    if (t.startsWith("struct:")) {
      const name = t.slice(7);
      if (seen.has(name)) return false;
      seen.add(name);
      const info = this.structs.get(name);
      return info ? info.fields.every((f) => this.llIsCopy(f.type, seen)) : false;
    }
    return false;
  }

  /** Whether a struct transitively owns droppable (heap) fields. */
  private structDroppable(name: string, seen = new Set<string>()): boolean {
    if (seen.has(name)) return false;
    seen.add(name);
    const info = this.structs.get(name);
    return info ? info.fields.some((f) => this.llIsDroppable(f.type, seen)) : false;
  }

  /** Owning types with heap resources to destroy (Stage 3). */
  private llIsDroppable(t: ResolvedType, seen = new Set<string>()): boolean {
    if (refInfo(t)) return false;
    if (t === "string") return true;
    if (t.startsWith("struct:")) return this.structDroppable(t.slice(7), seen);
    if (t.startsWith("arr:")) return this.llIsDroppable(arrayElemType(t), seen);
    return false;
  }

  /** Emit destruction of the value at pointer `ptr` (recursive for
   *  structs/arrays; strings via @kr_drop_string). */
  private emitDropValue(b: Builder, type: ResolvedType, ptr: string): void {
    if (b.dead || !this.llIsDroppable(type)) return;
    if (type === "string") {
      this.dropStringUsed = true;
      b.emit(`  call void @kr_drop_string(ptr ${ptr})`);
      return;
    }
    if (type.startsWith("struct:")) {
      this.dropStructUsed.add(type.slice(7));
      b.emit(`  call void @kr_drop_${type.slice(7)}(ptr ${ptr})`);
      return;
    }
    if (type.startsWith("arr:")) {
      const elem = arrayElemType(type);
      const n = arrayLenOf(type);
      const entryLabel = b.currentLabel;
      const loop = b.label();
      const step = b.label();
      const exit = b.label();
      const next = b.temp();
      b.branch(loop);
      b.startBlock(loop);
      const i = b.temp();
      b.emit(`  ${i} = phi i64 [ 0, %${entryLabel} ], [ ${next}, %${step} ]`);
      const done = b.temp();
      b.emit(`  ${done} = icmp sge i64 ${i}, ${n}`);
      b.condBranch(done, exit, step);
      b.startBlock(step);
      const ep = b.temp();
      b.emit(`  ${ep} = getelementptr inbounds ${llType(type)}, ptr ${ptr}, i64 0, i64 ${i}`);
      this.emitDropValue(b, elem, ep);
      b.emit(`  ${next} = add i64 ${i}, 1`);
      b.branch(loop);
      b.startBlock(exit);
      return;
    }
    // chan/task handles: no destructor in v1 (runtime-managed).
  }

  /** Destroy the current scope's live owned variables (reverse order). */
  private emitScopeDrops(b: Builder): void {
    const list = b.ownedLists[b.ownedLists.length - 1];
    for (let i = list.length - 1; i >= 0; i--) {
      const slot = list[i];
      if (slot.live && this.llIsDroppable(slot.type)) {
        this.emitDropValue(b, slot.type, slot.ptr);
        slot.live = false;
      }
    }
  }

  /** Destroy every live owned variable, innermost scope first. */
  private emitAllDrops(b: Builder): void {
    for (let s = b.ownedLists.length - 1; s >= 0; s--) {
      const list = b.ownedLists[s];
      for (let i = list.length - 1; i >= 0; i--) {
        const slot = list[i];
        if (slot.live && this.llIsDroppable(slot.type)) {
          this.emitDropValue(b, slot.type, slot.ptr);
          slot.live = false;
        }
      }
    }
  }

  // ---- branch ownership snapshots ----
  // Live flags are mutated while generating a branch; snapshots keep
  // one path's consumption from hiding another path's required drop
  // (the checker merges moved state the same way). After a construct
  // a slot owns its value only if it does so on every falling-through
  // path; a non-falling branch contributes identity (null).

  private snapshotLive(b: Builder): boolean[] {
    const out: boolean[] = [];
    for (const list of b.ownedLists) for (const s of list) out.push(s.live);
    return out;
  }

  private restoreLive(b: Builder, flags: boolean[]): void {
    const flat: Slot[] = [];
    for (const list of b.ownedLists) flat.push(...list);
    if (flat.length !== flags.length) {
      throw new Error("internal error: ownership snapshot size mismatch in LLVM emitter");
    }
    flat.forEach((s, i) => { s.live = flags[i]; });
  }

  private mergeLive(b: Builder, sets: (boolean[] | null)[]): void {
    const flat: Slot[] = [];
    for (const list of b.ownedLists) flat.push(...list);
    flat.forEach((s, i) => { s.live = sets.every((x) => x === null || x[i]); });
  }

  /** True when evaluating `expr` yields a fresh owned temporary
   *  rather than borrowing a place: call results, `+` concatenations,
   *  and string indexing (@kr_str_at copies). Used to destroy
   *  discarded statement-level temporaries (say/expression). */
  private llIsTempValue(b: Builder, expr: Expr, resultType: ResolvedType): boolean {
    switch (expr.kind) {
      case "call": return true;
      case "binary": return expr.operator === "+" && underlyingType(resultType) === "string";
      case "index": {
        const ot = this.placeStaticType(b, expr.object);
        if (ot) return underlyingType(ot) === "string";
        // Non-place object (e.g. a call result): indexing a temporary
        // string produces a fresh @kr_str_at temporary.
        return this.llIsTempValue(b, expr.object, "string");
      }
      default: return false;
    }
  }

  private isPlace(expr: Expr): boolean {
    return expr.kind === "variable" || expr.kind === "field" || (expr.kind === "unary" && expr.operator === "*")
      || (expr.kind === "index" && this.isPlace(expr.object));
  }

  /** Bounds-checked element address of the array at `basePtr` (`arr:<elem>:<len>`). */
  private arrayElemAddress(b: Builder, basePtr: string, arrType: ResolvedType, idx: Operand): { ptr: string; type: ResolvedType } {
    const len = arrayLenOf(arrType);
    const elemType = arrayElemType(arrType);
    const lo = b.temp();
    b.emit(`  ${lo} = icmp slt i64 ${idx.value}, 0`);
    const hi = b.temp();
    b.emit(`  ${hi} = icmp sge i64 ${idx.value}, ${len}`);
    const oor = b.temp();
    b.emit(`  ${oor} = or i1 ${lo}, ${hi}`);
    const oobLabel = b.label();
    const okLabel = b.label();
    b.condBranch(oor, oobLabel, okLabel);
    b.startBlock(oobLabel);
    b.emit(`  call void @abort()`);
    b.emit("  unreachable");
    b.startBlock(okLabel);
    const out = b.temp();
    b.emit(`  ${out} = getelementptr inbounds ${llType(arrType)}, ptr ${basePtr}, i64 0, i64 ${idx.value}`);
    return { ptr: out, type: elemType };
  }

  /**
   * Static type of a place-shaped expression without emitting code
   * (slot/struct lookups only). Used to dispatch string indexing
   * before place addressing, since string elements are not places.
   */
  private placeStaticType(b: Builder, expr: Expr): ResolvedType | undefined {
    switch (expr.kind) {
      case "variable": return b.tryLookup(expr.name)?.type;
      case "field": {
        const pt = this.placeStaticType(b, expr.object);
        if (!pt) return undefined;
        const u = underlyingType(pt);
        if (!u.startsWith("struct:")) return undefined;
        const info = this.structs.get(u.slice(7));
        return info?.fields.find((f) => f.name === expr.name)?.type;
      }
      case "index": {
        const pt = this.placeStaticType(b, expr.object);
        if (!pt) return undefined;
        const u = underlyingType(pt);
        return u.startsWith("arr:") ? arrayElemType(u) : undefined;
      }
      case "unary": {
        if (expr.operator !== "*") return undefined;
        const ot = this.exprStaticType(b, expr.operand);
        const r = ot ? refInfo(ot) : null;
        return r ? r.inner : undefined;
      }
      default: return undefined;
    }
  }

  private exprStaticType(b: Builder, expr: Expr): ResolvedType | undefined {
    const pt = this.placeStaticType(b, expr);
    if (pt) return pt;
    if (expr.kind === "call") return this.sigs.get(expr.callee)?.returnType;
    if (expr.kind === "string") return "string";
    return undefined;
  }

  private genStringAt(b: Builder, obj: Operand, idx: Operand): Operand {
    this.strAtUsed = true;
    const out = b.temp();
    b.emit(`  ${out} = call %kr_string @kr_str_at(%kr_string ${obj.value}, i64 ${idx.value})`);
    return { value: out, type: "string" };
  }

  private asStringValue(b: Builder, obj: Operand): Operand {
    const r = refInfo(obj.type);
    return r ? this.load(b, obj.value, r.inner) : obj;
  }

  /** Address of the object a field is accessed through, plus its (underlying) type. */
  private objectAddress(b: Builder, expr: Expr): { ptr: string; type: ResolvedType } {
    if (expr.kind === "variable") {
      const slot = b.lookup(expr.name);
      if (slot.type.startsWith("&")) {
        const loaded = this.load(b, slot.ptr, slot.type);
        return { ptr: loaded.value, type: underlyingType(slot.type) };
      }
      return { ptr: slot.ptr, type: slot.type };
    }
    if (expr.kind === "unary" && expr.operator === "*") {
      const op = this.genExpr(b, expr.operand);
      return { ptr: op.value, type: underlyingType(op.type) };
    }
    const addr = this.addressOf(b, expr);
    return { ptr: addr.ptr, type: underlyingType(addr.type) };
  }

  private addressOf(b: Builder, expr: Expr): { ptr: string; type: ResolvedType } {
    if (expr.kind === "variable") {
      const slot = b.lookup(expr.name);
      return { ptr: slot.ptr, type: slot.type };
    }
    if (expr.kind === "field") {
      const parent = this.objectAddress(b, expr.object);
      const structName = underlyingType(parent.type).startsWith("struct:") ? underlyingType(parent.type).slice(7) : "";
      const info = this.structs.get(structName)!;
      const idx = info.fields.findIndex((f) => f.name === expr.name);
      const out = b.temp();
      b.emit(`  ${out} = getelementptr inbounds %struct.${info.name}, ptr ${parent.ptr}, i32 0, i32 ${idx}`);
      return { ptr: out, type: info.fields[idx].type };
    }
    if (expr.kind === "index") {
      const idx = this.genExpr(b, expr.index);
      const parent = this.objectAddress(b, expr.object);
      return this.arrayElemAddress(b, parent.ptr, underlyingType(parent.type), idx);
    }
    if (expr.kind === "unary" && expr.operator === "*") {
      const op = this.genExpr(b, expr.operand);
      const r = refInfo(op.type)!;
      return { ptr: op.value, type: r.inner };
    }
    throw new Error("internal error: addressOf on a non-place in LLVM emitter");
  }

  // ---- binary operators ----

  binaryValues(b: Builder, op: string, l: Operand, r: Operand): Operand {
    const numeric = (t: ResolvedType) => t === "i64" || t === "f64";
    if (op === "+" && underlyingType(l.type) === "string" && underlyingType(r.type) === "string") {
      const lv = this.asStringValue(b, l);
      const rv = this.asStringValue(b, r);
      this.strConcatUsed = true;
      const out = b.temp();
      b.emit(`  ${out} = call %kr_string @kr_str_concat(%kr_string ${lv.value}, %kr_string ${rv.value})`);
      return { value: out, type: "string" };
    }
    if ((op === "==" || op === "!=")) {
      if (l.type === "string" && r.type === "string") {
        const lPtr = b.temp();
        b.emit(`  ${lPtr} = extractvalue %kr_string ${l.value}, 0`);
        const lLen = b.temp();
        b.emit(`  ${lLen} = extractvalue %kr_string ${l.value}, 1`);
        const rPtr = b.temp();
        b.emit(`  ${rPtr} = extractvalue %kr_string ${r.value}, 0`);
        const rLen = b.temp();
        b.emit(`  ${rLen} = extractvalue %kr_string ${r.value}, 1`);
        const lenEq = b.temp();
        b.emit(`  ${lenEq} = icmp eq i64 ${lLen}, ${rLen}`);
        const ltCond = b.temp();
        b.emit(`  ${ltCond} = icmp slt i64 ${lLen}, ${rLen}`);
        const minLen = b.temp();
        b.emit(`  ${minLen} = select i1 ${ltCond}, i64 ${lLen}, i64 ${rLen}`);
        const cmp = b.temp();
        b.emit(`  ${cmp} = call i32 @memcmp(ptr ${lPtr}, ptr ${rPtr}, i64 ${minLen})`);
        const cmpEq = b.temp();
        b.emit(`  ${cmpEq} = icmp eq i32 ${cmp}, 0`);
        const eq = b.temp();
        b.emit(`  ${eq} = and i1 ${lenEq}, ${cmpEq}`);
        if (op === "==") return { value: eq, type: "bool" };
        const out = b.temp();
        b.emit(`  ${out} = xor i1 ${eq}, true`);
        return { value: out, type: "bool" };
      }
      if (l.type.startsWith("enum:") && l.type === r.type) {
        const out = b.temp();
        b.emit(`  ${out} = icmp ${op === "==" ? "eq" : "ne"} i64 ${l.value}, ${r.value}`);
        return { value: out, type: "bool" };
      }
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

  // ---- expressions ----

  genExpr(b: Builder, expr: Expr, move = false): Operand {
    switch (expr.kind) {
      case "number":
        return expr.isFloat
          ? { value: expr.raw, type: "f64" }
          : { value: expr.raw, type: "i64" };
      case "string": {
        const ptr = this.stringConstant(expr.value);
        const len = new TextEncoder().encode(expr.value).length;
        const t1 = b.temp();
        b.emit(`  ${t1} = insertvalue %kr_string zeroinitializer, ptr ${ptr}, 0`);
        const t2 = b.temp();
        b.emit(`  ${t2} = insertvalue %kr_string ${t1}, i64 ${len}, 1`);
        const t3 = b.temp();
        b.emit(`  ${t3} = insertvalue %kr_string ${t2}, i1 false, 2`);
        return { value: t3, type: "string" };
      }
      case "bool":
        return { value: expr.value ? "true" : "false", type: "bool" };
      case "variable": {
        const slot = b.lookup(expr.name);
        // A read in a transfer context hands ownership to the
        // consumer: the slot no longer owns the value.
        if (move) slot.live = false;
        return this.load(b, slot.ptr, slot.type);
      }
      case "field":
        return this.genField(b, expr);
      case "index": {
        const peek = this.placeStaticType(b, expr.object);
        if (peek && underlyingType(peek) === "string") {
          const obj = this.asStringValue(b, this.genExpr(b, expr.object));
          const idx = this.genExpr(b, expr.index);
          return this.genStringAt(b, obj, idx);
        }
        if (this.isPlace(expr.object)) {
          const addr = this.addressOf(b, expr);
          return this.load(b, addr.ptr, addr.type);
        }
        const idx = this.genExpr(b, expr.index);
        let obj = this.genExpr(b, expr.object);
        const r = refInfo(obj.type);
        if (r) obj = this.load(b, obj.value, r.inner);
        if (underlyingType(obj.type) === "string") {
          return this.genStringAt(b, obj, idx);
        }
        const ptr = b.slotName();
        b.emit(`  ${ptr} = alloca ${llType(obj.type)}`);
        this.store(b, ptr, obj);
        const addr = this.arrayElemAddress(b, ptr, underlyingType(obj.type), idx);
        return this.load(b, addr.ptr, addr.type);
      }
      case "arrayLiteral": {
        const elemOps = expr.elements.map((e) => this.genExpr(b, e, true));
        const elemType = elemOps[0].type;
        const arrType: ResolvedType = `arr:${elemType}:${elemOps.length}`;
        const ptr = b.slotName();
        b.emit(`  ${ptr} = alloca ${llType(arrType)}`);
        elemOps.forEach((op, i) => {
          const converted = this.convert(b, op, elemType);
          const ep = b.temp();
          b.emit(`  ${ep} = getelementptr inbounds ${llType(arrType)}, ptr ${ptr}, i64 0, i64 ${i}`);
          b.emit(`  store ${llType(elemType)} ${converted.value}, ptr ${ep}`);
        });
        return this.load(b, ptr, arrType);
      }
      case "reference": {
        const addr = this.addressOf(b, expr.operand);
        return { value: addr.ptr, type: `${expr.mutable ? "&mut " : "&"}${addr.type}` };
      }
      case "structLiteral": {
        const info = this.structs.get(expr.typeName)!;
        let current = "zeroinitializer";
        for (const f of expr.fields) {
          const idx = info.fields.findIndex((df) => df.name === f.name);
          const v = this.convert(b, this.genExpr(b, f.value, true), info.fields[idx].type);
          const out = b.temp();
          b.emit(`  ${out} = insertvalue %struct.${info.name} ${current}, ${llType(info.fields[idx].type)} ${v.value}, ${idx}`);
          current = out;
        }
        return { value: current, type: `struct:${info.name}` };
      }
      case "unary": {
        if (expr.operator === "*") {
          const addr = this.addressOf(b, expr);
          return this.load(b, addr.ptr, addr.type);
        }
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
      case "spawn":
      case "chanCreate":
        throw new KryptonError("spawn/chan<T>() concurrency is not supported by the LLVM backend yet; use --backend c", expr.line, expr.column, "KRY3102");
    }
  }

  private genField(b: Builder, expr: Extract<Expr, { kind: "field" }>): Operand {
    if (expr.object.kind === "variable" && this.enums.has(expr.object.name) && !b.tryLookup(expr.object.name)) {
      const info = this.enums.get(expr.object.name)!;
      const idx = info.variants.indexOf(expr.name);
      return { value: String(idx), type: `enum:${info.name}` };
    }
    if (this.isPlace(expr.object)) {
      const addr = this.addressOf(b, expr);
      return this.load(b, addr.ptr, addr.type);
    }
    let obj = this.genExpr(b, expr.object);
    const r = refInfo(obj.type);
    if (r) obj = this.load(b, obj.value, r.inner);
    const structName = underlyingType(obj.type).slice(7);
    const info = this.structs.get(structName)!;
    const idx = info.fields.findIndex((f) => f.name === expr.name);
    const out = b.temp();
    b.emit(`  ${out} = extractvalue %struct.${info.name} ${obj.value}, ${idx}`);
    return { value: out, type: info.fields[idx].type };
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
    if (name === "drop") {
      // Deterministic destruction: consume the argument and destroy
      // it in place (variables already live in allocas; temporaries
      // are materialised so they can be addressed).
      const argExpr = expr.args[0];
      const v = this.genExpr(b, argExpr, true);
      let ptr: string;
      if (argExpr.kind === "variable") {
        ptr = b.lookup(argExpr.name).ptr;
      } else {
        ptr = b.slotName();
        b.emit(`  ${ptr} = alloca ${llType(v.type)}`);
        this.store(b, ptr, v);
      }
      this.emitDropValue(b, v.type, ptr);
      return { value: "", type: "void" };
    }
    const sig0 = this.sigs.get(name);
    const moves = expr.args.map((_, i) => {
      switch (name) {
        case "len": case "chars": case "slice": case "sha256": case "abs":
        case "min": case "max": case "i64": case "f64": case "send": case "recv":
          return false;
        case "join": return i === 0;
        default: return sig0 ? !this.llIsCopy(sig0.params[i]) : false;
      }
    });
    const args = expr.args.map((a, i) => this.genExpr(b, a, moves[i]));
    const out = b.temp();
    switch (name) {
      case "len": {
        if (isArrayType(args[0].type)) {
          return { value: String(arrayLenOf(underlyingType(args[0].type))), type: "i64" };
        }
        const a = args[0].type === "string" ? args[0] : this.genExpr(b, { kind: "unary", operator: "*", operand: expr.args[0], line: expr.line, column: expr.column });
        b.emit(`  ${out} = extractvalue %kr_string ${a.value}, 1`);
        return { value: out, type: "i64" };
      }
      case "chars": {
        const a = args[0].type === "string" ? args[0] : this.genExpr(b, { kind: "unary", operator: "*", operand: expr.args[0], line: expr.line, column: expr.column });
        this.strCharsUsed = true;
        b.emit(`  ${out} = call i64 @kr_str_chars(%kr_string ${a.value})`);
        return { value: out, type: "i64" };
      }
      case "slice": {
        const a = args[0].type === "string" ? args[0] : this.genExpr(b, { kind: "unary", operator: "*", operand: expr.args[0], line: expr.line, column: expr.column });
        this.strSliceUsed = true;
        let endValue = args[2]?.value;
        if (args.length === 2) {
          endValue = b.temp();
          b.emit(`  ${endValue} = call i64 @kr_str_chars(%kr_string ${a.value})`);
        }
        b.emit(`  ${out} = call %kr_string @kr_str_slice(%kr_string ${a.value}, i64 ${args[1].value}, i64 ${endValue})`);
        return { value: out, type: "string" };
      }
      case "sha256": {
        const a = args[0].type === "string" ? args[0] : this.genExpr(b, { kind: "unary", operator: "*", operand: expr.args[0], line: expr.line, column: expr.column });
        // Pointer ABI (kr_sha256_hex_p): see kirLLVM.ts — by-value
        // kr_string miscompiles across the C/LLVM boundary.
        const inS = b.temp(); b.emit(`  ${inS} = alloca %kr_string`);
        const outS = b.temp(); b.emit(`  ${outS} = alloca %kr_string`);
        b.emit(`  store %kr_string ${a.value}, ptr ${inS}`);
        b.emit(`  call void @kr_sha256_hex_p(ptr ${inS}, ptr ${outS})`);
        b.emit(`  ${out} = load %kr_string, ptr ${outS}`);
        return { value: out, type: "string" };
      }
      case "send":
      case "recv":
      case "join":
      case "dup":
        throw new KryptonError(`${name} concurrency is not supported by the LLVM backend yet; use --backend c`, expr.line, expr.column, "KRY3102");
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
        b.emit(`  ${out} = select i1 ${cond}, ${llType(t)} ${args[0].value}, ${llType(t)} ${args[1].value}`);
        return { value: out, type: t };
      }
      case "i64": case "f64": {
        const target: ResolvedType = name === "i64" ? "i64" : "f64";
        return this.convert(b, args[0], target);
      }
      case "isSome": case "isOk": case "isNone": case "isErr": {
        const tag = b.temp();
        b.emit(`  ${tag} = extractvalue ${llType(args[0].type)} ${args[0].value}, 0`);
        const want = name === "isSome" || name === "isOk" ? 1 : 0;
        b.emit(`  ${out} = icmp eq i64 ${tag}, ${want}`);
        return { value: out, type: "bool" };
      }
      case "unwrapOr": {
        const infoName = underlyingType(args[0].type).slice(7);
        const info = this.structs.get(infoName);
        if (!info) return args[1];
        const valueIdx = info.fields.findIndex((f) => f.name === "value");
        const idx = valueIdx >= 0 ? valueIdx : info.fields.findIndex((f) => f.name === "ok");
        const ptype = info.fields[idx].type;
        const tag = b.temp();
        b.emit(`  ${tag} = extractvalue ${llType(args[0].type)} ${args[0].value}, 0`);
        const isSome = b.temp();
        b.emit(`  ${isSome} = icmp eq i64 ${tag}, 1`);
        const payload = b.temp();
        b.emit(`  ${payload} = extractvalue ${llType(args[0].type)} ${args[0].value}, ${idx}`);
        b.emit(`  ${out} = select i1 ${isSome}, ${llType(ptype)} ${payload}, ${llType(ptype)} ${args[1].value}`);
        return { value: out, type: ptype };
      }
      default: {
        const sig = this.sigs.get(name);
        if (!sig) throw new Error(`internal error: unknown function ${name} in LLVM emitter`);
        const rendered = args.map((a, i) => {
          const converted = this.convert(b, a, sig.params[i]);
          return `${llType(converted.type)} ${converted.value}`;
        });
        if (sig.returnType === "void") {
          b.emit(`  call void @${name}(${rendered.join(", ")})`);
          return { value: "", type: "void" };
        }
        b.emit(`  ${out} = call ${llType(sig.returnType)} @${name}(${rendered.join(", ")})`);
        return { value: out, type: sig.returnType };
      }
    }
  }

  private enumNameOperand(b: Builder, v: Operand): string {
    const info = this.enums.get(v.type.slice(5))!;
    let result = this.stringConstant(info.variants[info.variants.length - 1]);
    for (let i = info.variants.length - 2; i >= 0; i--) {
      const cond = b.temp();
      b.emit(`  ${cond} = icmp eq i64 ${v.value}, ${i}`);
      const sel = b.temp();
      b.emit(`  ${sel} = select i1 ${cond}, ptr ${this.stringConstant(info.variants[i])}, ptr ${result}`);
      result = sel;
    }
    return result;
  }

  // ---- statements ----

  genStatements(b: Builder, stmts: Statement[], returnType: ResolvedType): void {
    for (const stmt of stmts) this.genStatement(b, stmt, returnType);
  }

  private genBlock(b: Builder, stmts: Statement[], returnType: ResolvedType): void {
    b.pushScope();
    this.genStatements(b, stmts, returnType);
    // Scope exit destroys the block's owned variables (reverse order);
    // on the early-return path the return already destroyed them.
    if (!b.dead) this.emitScopeDrops(b);
    b.popScope();
  }

  private genStatement(b: Builder, stmt: Statement, returnType: ResolvedType): void {
    switch (stmt.kind) {
      case "declaration": {
        if (b.dead) return;
        let v = this.genExpr(b, stmt.value, true);
        if (b.dead) return;
        let varType = v.type;
        if (stmt.declaredType) {
          const dt = resolveRawType(stmt.declaredType.name, new Set([...this.structs.keys()]), new Set([...this.enums.keys()]));
          if (isRefinedInt(dt)) { v = this.convert(b, v, dt); varType = dt; }
        }
        const ptr = b.slotName();
        b.emit(`  ${ptr} = alloca ${llType(varType)}`);
        b.emit(`  store ${llType(varType)} ${v.value}, ptr ${ptr}`);
        b.bind(stmt.name, { ptr, type: varType, live: this.llIsDroppable(varType) });
        return;
      }
      case "say": {
        if (b.dead) return;
        const v = this.genExpr(b, stmt.value);
        if (b.dead) return;
        if (underlyingType(v.type) === "string") {
          const sv = this.asStringValue(b, v);
          const sPtr = b.temp();
          b.emit(`  ${sPtr} = extractvalue %kr_string ${sv.value}, 0`);
          const sLen = b.temp();
          b.emit(`  ${sLen} = extractvalue %kr_string ${sv.value}, 1`);
          const outStream = b.temp();
          b.emit(`  ${outStream} = load ptr, ptr @stdout`);
          b.emit(`  call i64 @fwrite(ptr ${sPtr}, i64 1, i64 ${sLen}, ptr ${outStream})`);
          b.emit(`  call i32 @putchar(i32 10)`);
          // A freshly produced temporary (concat, at, slice, call) is
          // owned by nobody: destroy it after printing. Borrowed
          // places (variables, fields, elements) must survive.
          if (this.llIsTempValue(b, stmt.value, v.type)) {
            const ptr = b.slotName();
            b.emit(`  ${ptr} = alloca %kr_string`);
            b.emit(`  store %kr_string ${sv.value}, ptr ${ptr}`);
            this.emitDropValue(b, "string", ptr);
          }
        } else if (v.type === "f64") {
          b.emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.double, double ${v.value})`);
        } else if (v.type === "bool") {
          const sel = b.temp();
          b.emit(`  ${sel} = select i1 ${v.value}, ptr @.str.true, ptr @.str.false`);
          b.emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.str, ptr ${sel})`);
        } else if (v.type.startsWith("enum:")) {
          const namePtr = this.enumNameOperand(b, v);
          b.emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.str, ptr ${namePtr})`);
        } else {
          b.emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.int, i64 ${v.value})`);
        }
        return;
      }
      case "assignment": {
        if (b.dead) return;
        const addr = this.addressOf(b, stmt.target);
        if (stmt.operator === "=") {
          const v = this.genExpr(b, stmt.value, true);
          const converted = this.convert(b, v, addr.type);
          // Overwriting destroys the previous occupant (after the RHS
          // is evaluated). Self-assignment is a no-op.
          const selfAssign =
            stmt.target.kind === "variable" && stmt.value.kind === "variable" && stmt.target.name === stmt.value.name;
          if (!selfAssign && this.llIsDroppable(addr.type)) {
            this.emitDropValue(b, addr.type, addr.ptr);
          }
          if (stmt.target.kind === "variable") {
            const slot = b.lookup(stmt.target.name);
            slot.live = this.llIsDroppable(slot.type);
          }
          b.emit(`  store ${llType(addr.type)} ${converted.value}, ptr ${addr.ptr}`);
        } else {
          const current = this.load(b, addr.ptr, addr.type);
          const rhs = this.genExpr(b, stmt.value);
          const result = this.binaryValues(b, stmt.operator[0], current, rhs);
          const converted = this.convert(b, result, addr.type);
          // The replaced value (a string buffer for +=) is destroyed
          // after the new value has been computed from it.
          if (this.llIsDroppable(addr.type)) {
            this.emitDropValue(b, addr.type, addr.ptr);
          }
          b.emit(`  store ${llType(addr.type)} ${converted.value}, ptr ${addr.ptr}`);
        }
        return;
      }
      case "expression": {
        if (b.dead) return;
        const v = this.genExpr(b, stmt.value);
        if (b.dead) return;
        const fresh =
          this.llIsTempValue(b, stmt.value, v.type) ||
          stmt.value.kind === "arrayLiteral" ||
          stmt.value.kind === "structLiteral";
        if (fresh && this.llIsDroppable(v.type)) {
          // Discarded temporary (e.g. a call result): materialise it
          // so it can be destroyed instead of leaking.
          const ptr = b.slotName();
          b.emit(`  ${ptr} = alloca ${llType(v.type)}`);
          this.store(b, ptr, v);
          this.emitDropValue(b, v.type, ptr);
        }
        return;
      }
      case "return": {
        if (b.dead) return;
        if (stmt.value && returnType !== "void") {
          const v = this.genExpr(b, stmt.value, true);
          const converted = this.convert(b, v, returnType);
          // Every other live local is destroyed before returning; a
          // returned variable was consumed above, so it survives. The
          // result is already an SSA value, so drops cannot affect it.
          this.emitAllDrops(b);
          b.emit(`  ret ${llType(returnType)} ${converted.value}`);
        } else {
          this.emitAllDrops(b);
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
        const before = this.snapshotLive(b);
        b.startBlock(thenLabel);
        this.genBlock(b, stmt.thenBranch, returnType);
        const thenFalls = !b.dead;
        const thenFlags = thenFalls ? this.snapshotLive(b) : null;
        this.restoreLive(b, before);
        if (!b.dead) b.branch(joinLabel);
        b.startBlock(elseLabel);
        let elseFlags: boolean[] | null = before;
        if (stmt.elseBranch) this.genBlock(b, stmt.elseBranch, returnType);
        const elseFalls = !b.dead;
        if (stmt.elseBranch) {
          elseFlags = elseFalls ? this.snapshotLive(b) : null;
          this.restoreLive(b, before);
        }
        if (!b.dead) b.branch(joinLabel);
        this.mergeLive(b, [thenFlags, elseFlags]);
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
        const beforeBody = this.snapshotLive(b);
        this.genBlock(b, stmt.body, returnType);
        // Body may run zero times: owned only if owned before AND after.
        this.mergeLive(b, [beforeBody, this.snapshotLive(b)]);
        if (!b.dead) b.branch(condLabel);
        b.startBlock(exitLabel);
        return;
      }
      case "match": {
        if (b.dead) return;
        const subject = this.genExpr(b, stmt.subject);
        const info = this.enums.get(subject.type.slice(5))!;
        const joinLabel = b.label();
        let falls = false;
        const before = this.snapshotLive(b);
        const armFlags: (boolean[] | null)[] = [];
        for (const arm of stmt.arms) {
          const bodyLabel = b.label();
          const nextLabel = b.label();
          if (arm.pattern === null) {
            b.branch(bodyLabel);
          } else {
            const idx = info.variants.indexOf(arm.pattern.variant);
            const cond = b.temp();
            b.emit(`  ${cond} = icmp eq i64 ${subject.value}, ${idx}`);
            b.condBranch(cond, bodyLabel, nextLabel);
          }
          b.startBlock(bodyLabel);
          this.restoreLive(b, before);
          this.genBlock(b, arm.body, returnType);
          armFlags.push(b.dead ? null : this.snapshotLive(b));
          this.restoreLive(b, before);
          if (!b.dead) { b.branch(joinLabel); falls = true; }
          b.startBlock(nextLabel);
        }
        if (!b.dead) { b.branch(joinLabel); falls = true; armFlags.push(before); }
        this.mergeLive(b, armFlags);
        if (falls) b.startBlock(joinLabel);
        else b.emit("  unreachable");
        return;
      }
    }
  }

  genFunction(fn: FunctionDecl): string {
    const sig = this.sigs.get(fn.name)!;
    const b = new Builder(this);
    const params = fn.params.map((_, i) => `${llType(sig.params[i])} %a${i}`);
    fn.params.forEach((p, i) => {
      const ptr = b.slotName();
      b.emit(`  ${ptr} = alloca ${llType(sig.params[i])}`);
      b.emit(`  store ${llType(sig.params[i])} %a${i}, ptr ${ptr}`);
      b.bind(p.name, { ptr, type: sig.params[i], live: this.llIsDroppable(sig.params[i]) });
    });
    this.genStatements(b, fn.body, sig.returnType);
    if (!b.dead) {
      // Fallthrough exit (void functions) destroys leftover owned values.
      this.emitAllDrops(b);
      if (sig.returnType === "void") b.emit("  ret void");
      else b.emit("  unreachable");
    }
    return `define ${llType(sig.returnType)} @${fn.name}(${params.join(", ")}) {\n${b.lines.join("\n")}\n}`;
  }

  genMain(program: Program): string {
    const b = new Builder(this);
    this.genStatements(b, program.statements, "void");
    if (!b.dead) {
      this.emitAllDrops(b);
      b.emit("  ret i32 0");
    }
    return `define i32 @main() {\n${b.lines.join("\n")}\n}`;
  }

  // ---- length-aware string helpers (v0.5.1 + Stage 3 drops) ----
  // Strings are %kr_string = { ptr, i64 byte-length, i1 owned }.
  // Indexing and slicing are by Unicode code point and allocate owned
  // copies (views would dangle once the source is dropped);
  // out-of-range accesses abort (the interpreter raises KRY5007).
  // Heap buffers carry owned=true; literals owned=false (static).

  private utf8ConsumedFn(): string[] {
    const b = new Builder(this);
    const c8 = b.temp(); b.emit(`  ${c8} = load i8, ptr %p`);
    const c = b.temp(); b.emit(`  ${c} = zext i8 ${c8} to i64`);
    const is1 = b.temp(); b.emit(`  ${is1} = icmp ult i64 ${c}, 128`);
    const ge2 = b.temp(); b.emit(`  ${ge2} = icmp uge i64 ${c}, 192`);
    const lt2 = b.temp(); b.emit(`  ${lt2} = icmp ult i64 ${c}, 224`);
    const is2 = b.temp(); b.emit(`  ${is2} = and i1 ${ge2}, ${lt2}`);
    const ge3 = b.temp(); b.emit(`  ${ge3} = icmp uge i64 ${c}, 224`);
    const lt3 = b.temp(); b.emit(`  ${lt3} = icmp ult i64 ${c}, 240`);
    const is3 = b.temp(); b.emit(`  ${is3} = and i1 ${ge3}, ${lt3}`);
    const ge4 = b.temp(); b.emit(`  ${ge4} = icmp uge i64 ${c}, 240`);
    const lt4 = b.temp(); b.emit(`  ${lt4} = icmp ult i64 ${c}, 248`);
    const is4 = b.temp(); b.emit(`  ${is4} = and i1 ${ge4}, ${lt4}`);
    const n1 = b.temp(); b.emit(`  ${n1} = select i1 ${is4}, i64 4, i64 1`);
    const n2 = b.temp(); b.emit(`  ${n2} = select i1 ${is3}, i64 3, i64 ${n1}`);
    const n3 = b.temp(); b.emit(`  ${n3} = select i1 ${is2}, i64 2, i64 ${n2}`);
    const n = b.temp(); b.emit(`  ${n} = select i1 ${is1}, i64 1, i64 ${n3}`);
    const tooBig = b.temp(); b.emit(`  ${tooBig} = icmp ugt i64 ${n}, %remaining`);
    const clamped = b.temp(); b.emit(`  ${clamped} = select i1 ${tooBig}, i64 %remaining, i64 ${n}`);
    b.emit(`  ret i64 ${clamped}`);
    return [`define i64 @kr_utf8_consumed(ptr %p, i64 %remaining) {`, ...b.lines, `}`, ""];
  }

  private strConcatFn(): string[] {
    const b = new Builder(this);
    const pa = b.temp(); b.emit(`  ${pa} = extractvalue %kr_string %a, 0`);
    const la = b.temp(); b.emit(`  ${la} = extractvalue %kr_string %a, 1`);
    const pb = b.temp(); b.emit(`  ${pb} = extractvalue %kr_string %b, 0`);
    const lb = b.temp(); b.emit(`  ${lb} = extractvalue %kr_string %b, 1`);
    const total = b.temp(); b.emit(`  ${total} = add i64 ${la}, ${lb}`);
    const alloc = b.temp(); b.emit(`  ${alloc} = add i64 ${total}, 1`);
    const buf = b.temp(); b.emit(`  ${buf} = call ptr @malloc(i64 ${alloc})`);
    b.emit(`  call ptr @memcpy(ptr ${buf}, ptr ${pa}, i64 ${la})`);
    const pbEnd = b.temp(); b.emit(`  ${pbEnd} = getelementptr i8, ptr ${buf}, i64 ${la}`);
    b.emit(`  call ptr @memcpy(ptr ${pbEnd}, ptr ${pb}, i64 ${lb})`);
    const r0 = b.temp(); b.emit(`  ${r0} = insertvalue %kr_string zeroinitializer, ptr ${buf}, 0`);
    const r1 = b.temp(); b.emit(`  ${r1} = insertvalue %kr_string ${r0}, i64 ${total}, 1`);
    const r2 = b.temp(); b.emit(`  ${r2} = insertvalue %kr_string ${r1}, i1 true, 2`);
    b.emit(`  ret %kr_string ${r2}`);
    return [`define %kr_string @kr_str_concat(%kr_string %a, %kr_string %b) {`, ...b.lines, `}`, ""];
  }

  private strCharsFn(): string[] {
    const b = new Builder(this);
    const p = b.temp(); b.emit(`  ${p} = extractvalue %kr_string %s, 0`);
    const len = b.temp(); b.emit(`  ${len} = extractvalue %kr_string %s, 1`);
    const loop = b.label();
    const step = b.label();
    const exit = b.label();
    const nextOff = b.temp();
    const nextCnt = b.temp();
    b.branch(loop);
    b.startBlock(loop);
    const off = b.temp();
    const cnt = b.temp();
    b.emit(`  ${off} = phi i64 [ 0, %entry ], [ ${nextOff}, %${step} ]`);
    b.emit(`  ${cnt} = phi i64 [ 0, %entry ], [ ${nextCnt}, %${step} ]`);
    const done = b.temp(); b.emit(`  ${done} = icmp sge i64 ${off}, ${len}`);
    b.condBranch(done, exit, step);
    b.startBlock(step);
    const ptr = b.temp(); b.emit(`  ${ptr} = getelementptr i8, ptr ${p}, i64 ${off}`);
    const rem = b.temp(); b.emit(`  ${rem} = sub i64 ${len}, ${off}`);
    const n = b.temp(); b.emit(`  ${n} = call i64 @kr_utf8_consumed(ptr ${ptr}, i64 ${rem})`);
    b.emit(`  ${nextOff} = add i64 ${off}, ${n}`);
    b.emit(`  ${nextCnt} = add i64 ${cnt}, 1`);
    b.branch(loop);
    b.startBlock(exit);
    b.emit(`  ret i64 ${cnt}`);
    return [`define i64 @kr_str_chars(%kr_string %s) {`, ...b.lines, `}`, ""];
  }

  private strAtFn(): string[] {
    const b = new Builder(this);
    const p = b.temp(); b.emit(`  ${p} = extractvalue %kr_string %s, 0`);
    const len = b.temp(); b.emit(`  ${len} = extractvalue %kr_string %s, 1`);
    const loop = b.label();
    const body = b.label();
    const step = b.label();
    const hit = b.label();
    const oob = b.label();
    const nextOff = b.temp();
    const nextCur = b.temp();
    const neg = b.temp(); b.emit(`  ${neg} = icmp slt i64 %idx, 0`);
    b.condBranch(neg, oob, loop);
    b.startBlock(loop);
    const off = b.temp();
    const cur = b.temp();
    b.emit(`  ${off} = phi i64 [ 0, %entry ], [ ${nextOff}, %${step} ]`);
    b.emit(`  ${cur} = phi i64 [ 0, %entry ], [ ${nextCur}, %${step} ]`);
    const done = b.temp(); b.emit(`  ${done} = icmp sge i64 ${off}, ${len}`);
    b.condBranch(done, oob, body);
    b.startBlock(body);
    const found = b.temp(); b.emit(`  ${found} = icmp eq i64 ${cur}, %idx`);
    b.condBranch(found, hit, step);
    b.startBlock(step);
    const ptr = b.temp(); b.emit(`  ${ptr} = getelementptr i8, ptr ${p}, i64 ${off}`);
    const rem = b.temp(); b.emit(`  ${rem} = sub i64 ${len}, ${off}`);
    const n = b.temp(); b.emit(`  ${n} = call i64 @kr_utf8_consumed(ptr ${ptr}, i64 ${rem})`);
    b.emit(`  ${nextOff} = add i64 ${off}, ${n}`);
    b.emit(`  ${nextCur} = add i64 ${cur}, 1`);
    b.branch(loop);
    b.startBlock(hit);
    const hptr = b.temp(); b.emit(`  ${hptr} = getelementptr i8, ptr ${p}, i64 ${off}`);
    const hrem = b.temp(); b.emit(`  ${hrem} = sub i64 ${len}, ${off}`);
    const hn = b.temp(); b.emit(`  ${hn} = call i64 @kr_utf8_consumed(ptr ${hptr}, i64 ${hrem})`);
    const alloc = b.temp(); b.emit(`  ${alloc} = add i64 ${hn}, 1`);
    const buf = b.temp(); b.emit(`  ${buf} = call ptr @malloc(i64 ${alloc})`);
    b.emit(`  call ptr @memcpy(ptr ${buf}, ptr ${hptr}, i64 ${hn})`);
    const r0 = b.temp(); b.emit(`  ${r0} = insertvalue %kr_string zeroinitializer, ptr ${buf}, 0`);
    const r1 = b.temp(); b.emit(`  ${r1} = insertvalue %kr_string ${r0}, i64 ${hn}, 1`);
    const r2 = b.temp(); b.emit(`  ${r2} = insertvalue %kr_string ${r1}, i1 true, 2`);
    b.emit(`  ret %kr_string ${r2}`);
    b.startBlock(oob);
    b.emit(`  call void @abort()`);
    b.emit(`  unreachable`);
    return [`define %kr_string @kr_str_at(%kr_string %s, i64 %idx) {`, ...b.lines, `}`, ""];
  }

  private strSliceFn(): string[] {
    const b = new Builder(this);
    const p = b.temp(); b.emit(`  ${p} = extractvalue %kr_string %s, 0`);
    const len = b.temp(); b.emit(`  ${len} = extractvalue %kr_string %s, 1`);
    const total = b.temp(); b.emit(`  ${total} = call i64 @kr_str_chars(%kr_string %s)`);
    const walkA = b.label();
    const stepA = b.label();
    const walkB = b.label();
    const stepB = b.label();
    const hit = b.label();
    const oob = b.label();
    const nextOffA = b.temp();
    const nextCurA = b.temp();
    const nextOffB = b.temp();
    const nextCurB = b.temp();
    const bad1 = b.temp(); b.emit(`  ${bad1} = icmp slt i64 %start, 0`);
    const bad2 = b.temp(); b.emit(`  ${bad2} = icmp slt i64 %end, %start`);
    const bad3 = b.temp(); b.emit(`  ${bad3} = icmp sgt i64 %end, ${total}`);
    const badA = b.temp(); b.emit(`  ${badA} = or i1 ${bad1}, ${bad2}`);
    const bad = b.temp(); b.emit(`  ${bad} = or i1 ${badA}, ${bad3}`);
    b.condBranch(bad, oob, walkA);
    b.startBlock(walkA);
    const offA = b.temp();
    const curA = b.temp();
    b.emit(`  ${offA} = phi i64 [ 0, %entry ], [ ${nextOffA}, %${stepA} ]`);
    b.emit(`  ${curA} = phi i64 [ 0, %entry ], [ ${nextCurA}, %${stepA} ]`);
    const doneA = b.temp(); b.emit(`  ${doneA} = icmp sge i64 ${curA}, %start`);
    b.condBranch(doneA, walkB, stepA);
    b.startBlock(stepA);
    const ptrA = b.temp(); b.emit(`  ${ptrA} = getelementptr i8, ptr ${p}, i64 ${offA}`);
    const remA = b.temp(); b.emit(`  ${remA} = sub i64 ${len}, ${offA}`);
    const nA = b.temp(); b.emit(`  ${nA} = call i64 @kr_utf8_consumed(ptr ${ptrA}, i64 ${remA})`);
    b.emit(`  ${nextOffA} = add i64 ${offA}, ${nA}`);
    b.emit(`  ${nextCurA} = add i64 ${curA}, 1`);
    b.branch(walkA);
    b.startBlock(walkB);
    const offB = b.temp();
    const curB = b.temp();
    b.emit(`  ${offB} = phi i64 [ ${offA}, %${walkA} ], [ ${nextOffB}, %${stepB} ]`);
    b.emit(`  ${curB} = phi i64 [ ${curA}, %${walkA} ], [ ${nextCurB}, %${stepB} ]`);
    const doneB = b.temp(); b.emit(`  ${doneB} = icmp sge i64 ${curB}, %end`);
    b.condBranch(doneB, hit, stepB);
    b.startBlock(stepB);
    const ptrB = b.temp(); b.emit(`  ${ptrB} = getelementptr i8, ptr ${p}, i64 ${offB}`);
    const remB = b.temp(); b.emit(`  ${remB} = sub i64 ${len}, ${offB}`);
    const nB = b.temp(); b.emit(`  ${nB} = call i64 @kr_utf8_consumed(ptr ${ptrB}, i64 ${remB})`);
    b.emit(`  ${nextOffB} = add i64 ${offB}, ${nB}`);
    b.emit(`  ${nextCurB} = add i64 ${curB}, 1`);
    b.branch(walkB);
    b.startBlock(hit);
    const lenR = b.temp(); b.emit(`  ${lenR} = sub i64 ${offB}, ${offA}`);
    const ptrR = b.temp(); b.emit(`  ${ptrR} = getelementptr i8, ptr ${p}, i64 ${offA}`);
    const alloc = b.temp(); b.emit(`  ${alloc} = add i64 ${lenR}, 1`);
    const buf = b.temp(); b.emit(`  ${buf} = call ptr @malloc(i64 ${alloc})`);
    b.emit(`  call ptr @memcpy(ptr ${buf}, ptr ${ptrR}, i64 ${lenR})`);
    const r0 = b.temp(); b.emit(`  ${r0} = insertvalue %kr_string zeroinitializer, ptr ${buf}, 0`);
    const r1 = b.temp(); b.emit(`  ${r1} = insertvalue %kr_string ${r0}, i64 ${lenR}, 1`);
    const r2 = b.temp(); b.emit(`  ${r2} = insertvalue %kr_string ${r1}, i1 true, 2`);
    b.emit(`  ret %kr_string ${r2}`);
    b.startBlock(oob);
    b.emit(`  call void @abort()`);
    b.emit(`  unreachable`);
    return [`define %kr_string @kr_str_slice(%kr_string %s, i64 %start, i64 %end) {`, ...b.lines, `}`, ""];
  }

  /** Emitted helper definitions for the string operations actually used. */
  stringHelperFns(): string[] {
    if (!this.strConcatUsed && !this.strAtUsed && !this.strSliceUsed && !this.strCharsUsed) return [];
    const lines: string[] = [];
    lines.push(...this.utf8ConsumedFn());
    if (this.strConcatUsed) lines.push(...this.strConcatFn());
    if (this.strCharsUsed || this.strSliceUsed) lines.push(...this.strCharsFn());
    if (this.strAtUsed) lines.push(...this.strAtFn());
    if (this.strSliceUsed) lines.push(...this.strSliceFn());
    return lines;
  }

  structTypeDefs(): string[] {
    return [...this.structs.values()].map((s) =>
      `%struct.${s.name} = type { ${s.fields.map((f) => llType(f.type)).join(", ")} }`);
  }

  // ---- deterministic destruction helpers (Stage 3) ----

  private krDropStringFn(): string[] {
    const b = new Builder(this);
    const cur = b.temp(); b.emit(`  ${cur} = load %kr_string, ptr %s`);
    const own = b.temp(); b.emit(`  ${own} = extractvalue %kr_string ${cur}, 2`);
    const ptr = b.temp(); b.emit(`  ${ptr} = extractvalue %kr_string ${cur}, 0`);
    const freeL = b.label();
    const doneL = b.label();
    b.condBranch(own, freeL, doneL);
    b.startBlock(freeL);
    b.emit(`  call void @free(ptr ${ptr})`);
    b.branch(doneL);
    b.startBlock(doneL);
    // Zero the value so an accidental second drop is a no-op.
    b.emit(`  store %kr_string zeroinitializer, ptr %s`);
    b.emit(`  ret void`);
    return [`define void @kr_drop_string(ptr %s) {`, ...b.lines, `}`, ""];
  }

  private structDropFn(name: string): string[] {
    const b = new Builder(this);
    const info = this.structs.get(name)!;
    info.fields.forEach((f, i) => {
      if (!this.llIsDroppable(f.type)) return;
      const fp = b.temp();
      b.emit(`  ${fp} = getelementptr inbounds %struct.${name}, ptr %v, i32 0, i32 ${i}`);
      this.emitDropValue(b, f.type, fp);
    });
    b.emit(`  ret void`);
    return [`define void @kr_drop_${name}(ptr %v) {`, ...b.lines, `}`, ""];
  }

  /** Drop helpers actually referenced by the generated bodies.
   *  Struct drop functions may pull in further struct/string drops,
   *  so the needed set is closed over struct fields first. */
  dropHelperFns(): string[] {
    const head: string[] = [];
    if (this.rangeCheckUsed) {
      head.push(
        "define i64 @kr_check_i64_range(i64 %v, i64 %lo, i64 %hi) {",
        "entry:",
        "  %below = icmp slt i64 %v, %lo",
        "  %above = icmp sgt i64 %v, %hi",
        "  %bad = or i1 %below, %above",
        "  br i1 %bad, label %trap, label %ok",
        "trap:",
        "  call void @abort()",
        "  unreachable",
        "ok:",
        "  ret i64 %v",
        "}",
        "",
      );
    }
    if (!this.dropStringUsed && this.dropStructUsed.size === 0 && head.length === 0) return [];
    const needed = new Set(this.dropStructUsed);
    let grew = true;
    while (grew) {
      grew = false;
      for (const name of [...needed]) {
        const info = this.structs.get(name)!;
        for (const f of info.fields) {
          let t = f.type;
          while (t.startsWith("arr:")) t = arrayElemType(t);
          if (t.startsWith("struct:") && this.llIsDroppable(t) && !needed.has(t.slice(7))) {
            needed.add(t.slice(7));
            grew = true;
          }
        }
      }
    }
    const lines: string[] = [];
    const structLines: string[] = [];
    for (const s of this.structs.values()) {
      if (needed.has(s.name)) structLines.push(...this.structDropFn(s.name));
    }
    if (this.dropStringUsed) lines.push(...this.krDropStringFn());
    lines.push(...structLines);
    return [...head, ...lines];
  }
}

export function emitLLVM(program: Program, profile: "minimal" | "standard" = "standard"): string {
  checkProgram(program, { runtimeProfile: profile });
  assertKirVerified(program); // KIR gate: invalid IR never reaches codegen (KRY0002)
  // Stage 5: LLVM IR is generated from verified KIR (see kirLLVM.ts).
  // The original AST-walking generator (emitLLVMLegacy below) is
  // retained dormant for reference during the transition.
  return emitLLVMFromKir(lowerToKir(program), profile);
}

/** Legacy AST-walking LLVM generator (pre-Stage 5), retained dormant. */
function emitLLVMLegacy(program: Program, profile: "minimal" | "standard" = "standard"): string {
  checkProgram(program, { runtimeProfile: profile });
  assertKirVerified(program); // KIR gate: invalid IR never reaches codegen (KRY0002)
  const gen = new ModuleGen();
  gen.registerTypes(program);
  const fnText = program.functions.filter((fn) => !fn.typeParams?.length).map((fn) => gen.genFunction(fn));
  const mainText = gen.genMain(program);

  const header = [
    "; Krypton v0.5.1 LLVM IR (opaque pointers; requires LLVM 15+)",
    "declare i32 @printf(ptr, ...)",
    "declare i32 @memcmp(ptr, ptr, i64)",
    "declare i64 @fwrite(ptr, i64, i64, ptr)",
    "declare i32 @putchar(i32)",
    "declare ptr @malloc(i64)",
    "declare void @free(ptr)",
    "declare i64 @kr_check_i64_range(i64, i64, i64)",
    "declare ptr @memcpy(ptr, ptr, i64)",
    "@stdout = external global ptr",
    "declare double @fabs(double)",
    "declare void @abort()",
    "%kr_string = type { ptr, i64, i1 }",
    ...(profile === "standard" ? ["declare void @kr_sha256_hex_p(ptr, ptr)"] : []),
    '@.fmt.int = private unnamed_addr constant [5 x i8] c"%ld\\0A\\00"',
    '@.fmt.double = private unnamed_addr constant [4 x i8] c"%g\\0A\\00"',
    '@.fmt.str = private unnamed_addr constant [4 x i8] c"%s\\0A\\00"',
    '@.str.true = private unnamed_addr constant [5 x i8] c"true\\00"',
    '@.str.false = private unnamed_addr constant [6 x i8] c"false\\00"',
    ...gen.structTypeDefs(),
    ...gen.globals,
    "",
  ];
  const helpers = gen.stringHelperFns();
  const dropHelpers = gen.dropHelperFns();
  return [...header, ...fnText, ...(fnText.length ? [""] : []), ...helpers, ...(helpers.length ? [""] : []), ...dropHelpers, ...(dropHelpers.length ? [""] : []), mainText, ""].join("\n");
}

void emitLLVMLegacy;

// Re-exported for callers that used the old type map name.
export { isMutableRefType };
