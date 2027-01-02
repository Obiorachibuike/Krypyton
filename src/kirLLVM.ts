// Stage 5: LLVM IR generation from KIR.
//
// `emitLLVMFromKir` consumes a verified KirModule (see kir.ts) and
// emits textual LLVM IR (opaque pointers) with the same runtime
// conventions as the original AST-based LLVM backend: %kr_string
// {ptr, i64, i1} values, %struct.<Name> named types, per-struct
// drop helpers, and the kr_str_* / kr_utf8_consumed /
// kr_check_i64_range helper functions in-module (so the minimal
// profile needs no runtime objects; sha256 comes from
// runtime/krypton_runtime.c in the standard profile).
// KIR slots become entry-block allocas, SSA values keep their
// %v<id> names, and blocks map to labelled LLVM blocks.
import { ResolvedType } from "./ast";
import { KirFunction, KirInstr, KirModule } from "./kir";
import { arrayElemType, arrayLenOf, refInfo, underlyingType } from "./semantic";
import { KryptonError } from "./token";

function sanitize(name: string): string {
  return name.replace(/[^A-Za-z0-9_$]/g, "_");
}

function llType(t: ResolvedType): string {
  if (t.startsWith("&")) return "ptr";
  if (t.startsWith("chan:") || t === "task") return "ptr";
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

/** Minimal IR builder shared by function bodies and helper fns. */
class IrBuilder {
  lines: string[] = ["entry:"];
  currentLabel = "entry";
  private tempSeq = 0;
  private labelSeq = 0;
  private splitSeq = 0;
  temp(): string { return `%t${this.tempSeq++}`; }
  label(): string { return `L${this.labelSeq++}`; }
  emit(s: string): void { this.lines.push(s); }
  startBlock(label: string): void {
    this.lines.push(`${label}:`);
    this.currentLabel = label;
  }
  branch(label: string): void { this.emit(`  br label %${label}`); }
  condBranch(cond: string, whenTrue: string, whenFalse: string): void {
    this.emit(`  br i1 ${cond}, label %${whenTrue}, label %${whenFalse}`);
  }
  /** End the current block and start a fresh continuation block. */
  splitHere(): string {
    const label = `${this.currentLabel}.s${this.splitSeq++}`;
    this.branch(label);
    this.startBlock(label);
    return label;
  }
}

class KirLLVMModule {
  structs = new Map<string, { name: string; fields: { name: string; type: ResolvedType }[] }>();
  enums = new Map<string, { name: string; variants: string[] }>();
  sigs = new Map<string, KirFunction>();
  globals: string[] = [];
  private strCounter = 0;
  private stringConstGlobals = new Map<KirInstr, string>();
  private enumStringGlobals = new Map<string, string>();
  private used = { concat: false, at: false, slice: false, chars: false, eq: false, dropString: false, range: false };
  private dropStructSet = new Set<string>();

  constructor(private mod: KirModule, private profile: "minimal" | "standard") {
    for (const s of mod.structs) this.structs.set(s.name, s);
    for (const e of mod.enums) this.enums.set(e.name, e);
    for (const fn of mod.functions) this.sigs.set(fn.name, fn);
    this.scan();
  }

  private enumStringGlobal(enumName: string, variant: string): string {
    const key = `${enumName}:${variant}`;
    const existing = this.enumStringGlobals.get(key);
    if (existing) return existing;
    const name = `@.enm${this.strCounter++}`;
    const bytes = new TextEncoder().encode(variant);
    this.globals.push(`${name} = private unnamed_addr constant [${bytes.length + 1} x i8] c"${llvmBytes(bytes)}\\00"`);
    this.enumStringGlobals.set(key, name);
    return name;
  }

  private stringConstGlobal(instr: KirInstr): string {
    const existing = this.stringConstGlobals.get(instr);
    if (existing) return existing;
    const value = JSON.parse(instr.constValue ?? '""') as string;
    const bytes = new TextEncoder().encode(value);
    const name = `@.kstr${this.strCounter++}`;
    this.globals.push(`${name} = private unnamed_addr constant [${bytes.length + 1} x i8] c"${llvmBytes(bytes)}\\00"`);
    this.stringConstGlobals.set(instr, name);
    return name;
  }

  private scan(): void {
    for (const fn of this.mod.functions) {
      for (const block of fn.blocks) {
        for (const instr of block.instrs) {
          if (instr.op === "const" && instr.constType === "string") this.stringConstGlobal(instr);
          if (instr.op === "builtin") {
            switch (instr.name) {
              case "str_concat": this.used.concat = true; break;
              case "str_at": this.used.at = true; break;
              case "slice": this.used.slice = true; this.used.chars = true; break;
              case "chars": this.used.chars = true; break;
              case "str_eq": this.used.eq = true; break;
              case "checkrange": this.used.range = true; break;
            }
          }
        }
      }
    }
    // Drop-helper closure (struct types named by drop instrs,
    // transitively through droppable fields).
    const visit = (t: ResolvedType): void => {
      if (t.startsWith("arr:")) { visit(arrayElemType(t)); return; }
      if (!t.startsWith("struct:")) return;
      const name = t.slice(7);
      if (this.dropStructSet.has(name)) return;
      this.dropStructSet.add(name);
      const info = this.structs.get(name);
      if (info) for (const f of info.fields) if (this.isDroppable(f.type)) visit(f.type);
    };
    for (const fn of this.mod.functions) {
      for (const block of fn.blocks) {
        for (const instr of block.instrs) {
          if (instr.op === "drop" && instr.resultType) {
            visit(instr.resultType);
            if (this.typeContainsDroppableString(instr.resultType)) this.used.dropString = true;
          }
          if (instr.op === "builtin" && instr.name === "drop" && instr.resultType) {
            visit(instr.resultType);
            if (this.typeContainsDroppableString(instr.resultType)) this.used.dropString = true;
          }
        }
      }
    }
    // Struct drop helpers may drop string fields.
    for (const name of this.dropStructSet) {
      const info = this.structs.get(name);
      if (info && info.fields.some((f) => this.typeContainsDroppableString(f.type))) this.used.dropString = true;
    }
  }

  private typeContainsDroppableString(t: ResolvedType, seen = new Set<string>()): boolean {
    if (t === "string") return true;
    if (t.startsWith("arr:")) return this.typeContainsDroppableString(arrayElemType(t), seen);
    if (t.startsWith("struct:")) {
      const name = t.slice(7);
      if (seen.has(name)) return false;
      seen.add(name);
      const info = this.structs.get(name);
      return info ? info.fields.some((f) => this.typeContainsDroppableString(f.type, seen)) : false;
    }
    return false;
  }

  private isDroppable(t: ResolvedType, seen = new Set<string>()): boolean {
    if (t === "string") return true;
    if (t.startsWith("arr:")) return this.isDroppable(arrayElemType(t), seen);
    if (t.startsWith("struct:")) {
      const name = t.slice(7);
      if (seen.has(name)) return false;
      seen.add(name);
      const info = this.structs.get(name);
      return info ? info.fields.some((f) => this.isDroppable(f.type, seen)) : false;
    }
    return false;
  }

  structTypeDefs(): string[] {
    return this.mod.structs.map((s) => `%struct.${s.name} = type { ${s.fields.map((f) => llType(f.type)).join(", ")} }`);
  }

  // ---- drop helpers ----

  private emitDropValue(b: IrBuilder, type: ResolvedType, ptr: string): void {
    if (!this.isDroppable(type)) return;
    if (type === "string") {
      this.used.dropString = true;
      b.emit(`  call void @kr_drop_string(ptr ${ptr})`);
      return;
    }
    if (type.startsWith("struct:")) {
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
    }
  }

  dropHelperFns(): string[] {
    const lines: string[] = [];
    if (this.used.range) lines.push(...this.rangeCheckFn());
    if (!this.used.dropString && this.dropStructSet.size === 0) return lines;
    if (this.used.dropString) lines.push(...this.krDropStringFn());
    for (const s of this.mod.structs) {
      if (this.dropStructSet.has(s.name)) lines.push(...this.structDropFn(s.name));
    }
    return lines;
  }

  private rangeCheckFn(): string[] {
    return [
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
    ];
  }

  private krDropStringFn(): string[] {
    const b = new IrBuilder();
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
    b.emit("  store %kr_string zeroinitializer, ptr %s");
    b.emit("  ret void");
    return ["define void @kr_drop_string(ptr %s) {", ...b.lines, "}", ""];
  }

  private structDropFn(name: string): string[] {
    const b = new IrBuilder();
    const info = this.structs.get(name)!;
    info.fields.forEach((f, i) => {
      if (!this.isDroppable(f.type)) return;
      const fp = b.temp();
      b.emit(`  ${fp} = getelementptr inbounds %struct.${name}, ptr %v, i32 0, i32 ${i}`);
      this.emitDropValue(b, f.type, fp);
    });
    b.emit("  ret void");
    return [`define void @kr_drop_${name}(ptr %v) {`, ...b.lines, "}", ""];
  }

  // ---- string helpers (mirroring the AST backend's IR) ----

  stringHelperFns(): string[] {
    if (!this.used.concat && !this.used.at && !this.used.slice && !this.used.chars && !this.used.eq) return [];
    const lines: string[] = [];
    lines.push(...this.utf8ConsumedFn());
    if (this.used.concat) lines.push(...this.strConcatFn());
    if (this.used.chars || this.used.slice) lines.push(...this.strCharsFn());
    if (this.used.at) lines.push(...this.strAtFn());
    if (this.used.slice) lines.push(...this.strSliceFn());
    if (this.used.eq) lines.push(...this.strEqFn());
    return lines;
  }

  private utf8ConsumedFn(): string[] {
    const b = new IrBuilder();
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
    return ["define i64 @kr_utf8_consumed(ptr %p, i64 %remaining) {", ...b.lines, "}", ""];
  }

  private strConcatFn(): string[] {
    const b = new IrBuilder();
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
    return ["define %kr_string @kr_str_concat(%kr_string %a, %kr_string %b) {", ...b.lines, "}", ""];
  }

  private strCharsFn(): string[] {
    const b = new IrBuilder();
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
    return ["define i64 @kr_str_chars(%kr_string %s) {", ...b.lines, "}", ""];
  }

  private strAtFn(): string[] {
    const b = new IrBuilder();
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
    b.emit("  call void @abort()");
    b.emit("  unreachable");
    return ["define %kr_string @kr_str_at(%kr_string %s, i64 %idx) {", ...b.lines, "}", ""];
  }

  private strSliceFn(): string[] {
    const b = new IrBuilder();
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
    b.emit("  call void @abort()");
    b.emit("  unreachable");
    return ["define %kr_string @kr_str_slice(%kr_string %s, i64 %start, i64 %end) {", ...b.lines, "}", ""];
  }

  private strEqFn(): string[] {
    const b = new IrBuilder();
    const la = b.temp(); b.emit(`  ${la} = extractvalue %kr_string %a, 1`);
    const lb = b.temp(); b.emit(`  ${lb} = extractvalue %kr_string %b, 1`);
    const lenEq = b.temp(); b.emit(`  ${lenEq} = icmp eq i64 ${la}, ${lb}`);
    const cmpL = b.label();
    const doneL = b.label();
    b.condBranch(lenEq, cmpL, doneL);
    b.startBlock(cmpL);
    const pa = b.temp(); b.emit(`  ${pa} = extractvalue %kr_string %a, 0`);
    const pb = b.temp(); b.emit(`  ${pb} = extractvalue %kr_string %b, 0`);
    const cmp = b.temp(); b.emit(`  ${cmp} = call i32 @memcmp(ptr ${pa}, ptr ${pb}, i64 ${la})`);
    const bytesEq = b.temp(); b.emit(`  ${bytesEq} = icmp eq i32 ${cmp}, 0`);
    b.branch(doneL);
    b.startBlock(doneL);
    const r = b.temp(); b.emit(`  ${r} = phi i1 [ false, %entry ], [ ${bytesEq}, %${cmpL} ]`);
    b.emit(`  ret i1 ${r}`);
    return ["define i1 @kr_str_eq(%kr_string %a, %kr_string %b) {", ...b.lines, "}", ""];
  }

  // ---- function bodies ----

  private enumNameOperand(b: IrBuilder, value: string, enumName: string): string {
    const info = this.enums.get(enumName)!;
    let result = this.enumStringGlobal(enumName, info.variants[info.variants.length - 1]);
    for (let i = info.variants.length - 2; i >= 0; i--) {
      const cond = b.temp();
      b.emit(`  ${cond} = icmp eq i64 ${value}, ${i}`);
      const sel = b.temp();
      b.emit(`  ${sel} = select i1 ${cond}, ptr ${this.enumStringGlobal(enumName, info.variants[i])}, ptr ${result}`);
      result = sel;
    }
    return result;
  }

  genFunction(fn: KirFunction): string[] {
    const valueTypes = new Map<number, ResolvedType>();
    for (const p of fn.params) valueTypes.set(p.value, p.type);
    for (const block of fn.blocks) {
      for (const instr of block.instrs) {
        if (instr.result !== undefined && instr.resultType) valueTypes.set(instr.result, instr.resultType);
      }
    }
    const typeOf = (id: number): ResolvedType => valueTypes.get(id) ?? "i64";
    const slotTypeOf = new Map<string, ResolvedType>();
    for (const block of fn.blocks) {
      for (const instr of block.instrs) {
        if (instr.op === "slot" && instr.slotType) slotTypeOf.set(instr.name ?? "", instr.slotType);
      }
    }
    const aliases = new Map<number, string>(); // addr.slot results -> slot ptrs
    const op = (id: number): string => aliases.get(id) ?? `%v${id}`;
    const lines: string[] = [];
    const retTy = llType(fn.returnType);
    const paramsText = fn.params.map((p) => `${llType(p.type)} %v${p.value}`).join(", ");
    lines.push(`define ${retTy} @${sanitize(fn.name)}(${paramsText}) {`);
    // Hoist slot + drop scratch allocas into the entry block.
    const slotAllocs: string[] = [];
    const seenSlots = new Set<string>();
    let dropScratch = 0;
    const scratchFor = new Map<KirInstr, string>();
    const shaScratch = new Map<KirInstr, [string, string]>();
    for (const block of fn.blocks) {
      for (const instr of block.instrs) {
        if (instr.op === "slot" && instr.slotType && !seenSlots.has(instr.name ?? "")) {
          seenSlots.add(instr.name ?? "");
          slotAllocs.push(`  %${sanitize(instr.name ?? "")} = alloca ${llType(instr.slotType)}`);
        }
        if (instr.op === "drop") {
          scratchFor.set(instr, `%ks${dropScratch++}`);
        }
        if (instr.op === "builtin" && instr.name === "sha256") {
          shaScratch.set(instr, [`%ks${dropScratch++}`, `%ks${dropScratch++}`]);
        }
      }
    }
    const scratchAllocs: string[] = [];
    for (const block of fn.blocks) {
      for (const instr of block.instrs) {
        if (instr.op === "drop" && instr.resultType) {
          scratchAllocs.push(`  ${scratchFor.get(instr)} = alloca ${llType(instr.resultType)}`);
        }
        if (instr.op === "builtin" && instr.name === "sha256") {
          const [inS, outS] = shaScratch.get(instr)!;
          scratchAllocs.push(`  ${inS} = alloca %kr_string`, `  ${outS} = alloca %kr_string`);
        }
      }
    }
    lines.push("entry:", ...slotAllocs, ...scratchAllocs);
    let boundsTrapUsed = false;
    const labelFor = (kirLabel: string, index: number): string => (index === 0 ? "entry" : `L_${sanitize(kirLabel)}`);
    const blockLabels = new Map<string, string>();
    fn.blocks.forEach((block, i) => blockLabels.set(block.label, labelFor(block.label, i)));
    const body = new IrBuilder();
    body.lines = [];
    body.currentLabel = "entry";
    const emit = (s: string): void => { body.emit(s); };
    const startBlock = (l: string): void => { body.startBlock(l); body.currentLabel = l; };

    const boundsCheck = (idxOperand: string, len: number): void => {
      boundsTrapUsed = true;
      const below = body.temp();
      emit(`  ${below} = icmp slt i64 ${idxOperand}, 0`);
      const above = body.temp();
      emit(`  ${above} = icmp sge i64 ${idxOperand}, ${len}`);
      const bad = body.temp();
      emit(`  ${bad} = or i1 ${below}, ${above}`);
      const okLabel = body.label();
      emit(`  br i1 ${bad}, label %bounds.trap, label %${okLabel}`);
      startBlock(okLabel);
    };

    fn.blocks.forEach((block, bi) => {
      if (bi > 0) startBlock(blockLabels.get(block.label)!);
      for (const instr of block.instrs) {
        const res = instr.result !== undefined ? `%v${instr.result}` : "";
        const args = instr.args.map(op);
        switch (instr.op) {
          case "const": {
            if (instr.constType === "string") {
              const g = this.stringConstGlobal(instr);
              const value = JSON.parse(instr.constValue ?? '""') as string;
              const byteLen = new TextEncoder().encode(value).length;
              const s0 = `${res}.s0`;
              const s1 = `${res}.s1`;
              emit(`  ${s0} = getelementptr inbounds [${byteLen + 1} x i8], ptr ${g}, i64 0, i64 0`);
              emit(`  ${s1} = insertvalue %kr_string zeroinitializer, ptr ${s0}, 0`);
              emit(`  ${res} = insertvalue %kr_string ${s1}, i64 ${byteLen}, 1`);
            } else if (instr.constType === "bool") {
              emit(`  ${res} = add i1 ${instr.constValue === "true" ? 1 : 0}, 0`);
            } else if (instr.constType === "f64") {
              emit(`  ${res} = fadd double ${llvmF64(instr.constValue ?? "0")}, 0.0`);
            } else {
              emit(`  ${res} = add i64 ${instr.constValue ?? "0"}, 0`);
            }
            break;
          }
          case "binop": {
            const sym = instr.symbol ?? "+";
            const lt = typeOf(instr.args[0]);
            const rt = instr.resultType ?? lt;
            const a = args[0];
            const c = args[1];
            if (rt === "f64") {
              const m: Record<string, string> = { "+": "fadd", "-": "fsub", "*": "fmul", "/": "fdiv", "%": "frem", "<": "olt", "<=": "ole", ">": "ogt", ">=": "oge", "==": "oeq", "!=": "one" };
              const code = m[sym] ?? "fadd";
              if (["<", "<=", ">", ">=", "==", "!="].includes(sym)) emit(`  ${res} = fcmp ${code} double ${a}, ${c}`);
              else emit(`  ${res} = ${code} double ${a}, ${c}`);
            } else {
              const m: Record<string, string> = { "+": "add", "-": "sub", "*": "mul", "/": "sdiv", "%": "srem" };
              const cm: Record<string, string> = { "<": "slt", "<=": "sle", ">": "sgt", ">=": "sge", "==": "eq", "!=": "ne" };
              if (cm[sym]) emit(`  ${res} = icmp ${cm[sym]} ${llType(lt)} ${a}, ${c}`);
              else emit(`  ${res} = ${m[sym] ?? "add"} i64 ${a}, ${c}`);
            }
            break;
          }
          case "unop": {
            if (instr.symbol === "!") emit(`  ${res} = xor i1 ${args[0]}, true`);
            else if (typeOf(instr.args[0]) === "f64") emit(`  ${res} = fsub double 0.0, ${args[0]}`);
            else emit(`  ${res} = sub i64 0, ${args[0]}`);
            break;
          }
          case "cast": {
            if (instr.resultType === "f64") emit(`  ${res} = sitofp i64 ${args[0]} to double`);
            else emit(`  ${res} = fptosi double ${args[0]} to i64`);
            break;
          }
          case "call": {
            const sig = this.sigs.get(instr.name ?? "");
            const rendered = instr.args.map((id, i) => `${llType(sig?.params[i].type ?? typeOf(id))} ${op(id)}`);
            if (sig && sig.returnType === "void") emit(`  call void @${sanitize(instr.name ?? "")}(${rendered.join(", ")})`);
            else emit(`  ${res} = call ${llType(instr.resultType ?? "void")} @${sanitize(instr.name ?? "")}(${rendered.join(", ")})`);
            break;
          }
          case "slot":
            break; // hoisted alloca
          case "load":
            emit(`  ${res} = load ${llType(instr.resultType ?? "i64")}, ptr %${sanitize(instr.name ?? "")}`);
            break;
          case "store": {
            const slotName = instr.name ?? "";
            const slotTy = slotTypeOf.get(slotName) ?? typeOf(instr.args[0]);
            emit(`  store ${llType(slotTy)} ${args[0]}, ptr %${sanitize(slotName)}`);
            break;
          }
          case "addr": {
            if (instr.symbol === "slot") {
              aliases.set(instr.result!, `%${sanitize(instr.name ?? "")}`);
            } else if (instr.symbol === "field") {
              const baseTy = underlyingType(typeOf(instr.args[0]));
              emit(`  ${res} = getelementptr inbounds ${llType(baseTy)}, ptr ${args[0]}, i32 0, i32 ${instr.fieldIndex ?? 0}`);
            } else {
              const baseInner = refInfo(typeOf(instr.args[0]))?.inner ?? "";
              const len = baseInner.startsWith("arr:") ? arrayLenOf(baseInner) : 0;
              boundsCheck(args[1], len);
              emit(`  ${res} = getelementptr inbounds ${llType(baseInner)}, ptr ${args[0]}, i64 0, i64 ${args[1]}`);
            }
            break;
          }
          case "loadptr": {
            const pointee = refInfo(typeOf(instr.args[0]))?.inner ?? instr.resultType ?? "i64";
            emit(`  ${res} = load ${llType(pointee)}, ptr ${args[0]}`);
            break;
          }
          case "storeptr": {
            const pointee = refInfo(typeOf(instr.args[0]))?.inner ?? typeOf(instr.args[1]);
            emit(`  store ${llType(pointee)} ${args[1]}, ptr ${args[0]}`);
            break;
          }
          case "structlit": {
            const sty = llType(`struct:${instr.name ?? ""}`);
            let cur = "undef";
            instr.args.forEach((id, i) => {
              const next = i === instr.args.length - 1 ? res : `${res}.i${i}`;
              emit(`  ${next} = insertvalue ${sty} ${cur}, ${llType(typeOf(id))} ${op(id)}, ${i}`);
              cur = next;
            });
            if (instr.args.length === 0) emit(`  ${res} = add i64 0, 0`); // unreachable: structs have >= 1 field
            break;
          }
          case "arraylit": {
            const aty = llType(instr.resultType ?? "");
            let cur = "zeroinitializer";
            instr.args.forEach((id, i) => {
              const next = i === instr.args.length - 1 ? res : `${res}.i${i}`;
              emit(`  ${next} = insertvalue ${aty} ${cur}, ${llType(typeOf(id))} ${op(id)}, ${i}`);
              cur = next;
            });
            break;
          }
          case "enumtag":
            emit(`  ${res} = add i64 ${instr.constValue ?? "0"}, 0`);
            break;
          case "print": {
            const t = typeOf(instr.args[0]);
            const a = args[0];
            if (t === "string") {
              const sPtr = body.temp();
              emit(`  ${sPtr} = extractvalue %kr_string ${a}, 0`);
              const sLen = body.temp();
              emit(`  ${sLen} = extractvalue %kr_string ${a}, 1`);
              const outStream = body.temp();
              emit(`  ${outStream} = load ptr, ptr @stdout`);
              emit(`  call i64 @fwrite(ptr ${sPtr}, i64 1, i64 ${sLen}, ptr ${outStream})`);
              emit("  call i32 @putchar(i32 10)");
            } else if (t === "f64") {
              emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.double, double ${a})`);
            } else if (t === "bool") {
              const sel = body.temp();
              emit(`  ${sel} = select i1 ${a}, ptr @.str.true, ptr @.str.false`);
              emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.str, ptr ${sel})`);
            } else if (t.startsWith("enum:")) {
              const namePtr = this.enumNameOperand(body, a, t.slice(5));
              emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.str, ptr ${namePtr})`);
            } else {
              emit(`  call i32 (ptr, ...) @printf(ptr @.fmt.int, i64 ${a})`);
            }
            break;
          }
          case "spawn":
            throw new KryptonError("spawn concurrency is not supported by the LLVM backend yet; use --backend c", instr.loc.line, instr.loc.column, "KRY3102");
          case "drop": {
            const t = instr.resultType ?? typeOf(instr.args[0]);
            const scratch = scratchFor.get(instr)!;
            emit(`  store ${llType(t)} ${args[0]}, ptr ${scratch}`);
            this.emitDropValue(body, t, scratch);
            break;
          }
          case "builtin": {
            this.genBuiltin(body, instr, res, args, typeOf, op, shaScratch);
            break;
          }
          case "br":
            emit(`  br label %${blockLabels.get(instr.targets?.[0] ?? "") ?? sanitize(instr.targets?.[0] ?? "")}`);
            break;
          case "condbr":
            emit(`  br i1 ${args[0]}, label %${blockLabels.get(instr.targets?.[0] ?? "") ?? sanitize(instr.targets?.[0] ?? "")}, label %${blockLabels.get(instr.targets?.[1] ?? "") ?? sanitize(instr.targets?.[1] ?? "")}`);
            break;
          case "ret":
            emit(instr.args.length ? `  ret ${llType(fn.returnType)} ${args[0]}` : "  ret void");
            break;
        }
      }
    });
    lines.push(...body.lines);
    if (boundsTrapUsed) {
      lines.push("bounds.trap:", "  call void @abort()", "  unreachable");
    }
    lines.push("}");
    return lines;
  }

  private genBuiltin(b: IrBuilder, instr: KirInstr, res: string, args: string[], typeOf: (id: number) => ResolvedType, op: (id: number) => string, shaScratch?: Map<KirInstr, [string, string]>): void {
    const name = instr.name ?? "";
    const a = (i: number): string => args[i];
    switch (name) {
      case "len":
        b.emit(`  ${res} = extractvalue %kr_string ${a(0)}, 1`);
        return;
      case "chars":
        b.emit(`  ${res} = call i64 @kr_str_chars(%kr_string ${a(0)})`);
        return;
      case "slice": {
        let end = a(2);
        if (instr.args.length === 2) {
          end = b.temp();
          b.emit(`  ${end} = call i64 @kr_str_chars(%kr_string ${a(0)})`);
        }
        b.emit(`  ${res} = call %kr_string @kr_str_slice(%kr_string ${a(0)}, i64 ${a(1)}, i64 ${end})`);
        return;
      }
      case "sha256": {
        // Pointer ABI (kr_sha256_hex_p): a by-value kr_string across
        // the C/LLVM boundary is MEMORY-class in SysV C but was
        // register-passed by bare LLVM declarations (crash in CI).
        const pair = shaScratch?.get(instr);
        if (pair) {
          b.emit(`  store %kr_string ${a(0)}, ptr ${pair[0]}`);
          b.emit(`  call void @kr_sha256_hex_p(ptr ${pair[0]}, ptr ${pair[1]})`);
          b.emit(`  ${res} = load %kr_string, ptr ${pair[1]}`);
        } else {
          const inS = b.temp(); b.emit(`  ${inS} = alloca %kr_string`);
          const outS = b.temp(); b.emit(`  ${outS} = alloca %kr_string`);
          b.emit(`  store %kr_string ${a(0)}, ptr ${inS}`);
          b.emit(`  call void @kr_sha256_hex_p(ptr ${inS}, ptr ${outS})`);
          b.emit(`  ${res} = load %kr_string, ptr ${outS}`);
        }
        return;
      }
      case "str_concat":
        b.emit(`  ${res} = call %kr_string @kr_str_concat(%kr_string ${a(0)}, %kr_string ${a(1)})`);
        return;
      case "str_eq":
        b.emit(`  ${res} = call i1 @kr_str_eq(%kr_string ${a(0)}, %kr_string ${a(1)})`);
        return;
      case "str_at":
        b.emit(`  ${res} = call %kr_string @kr_str_at(%kr_string ${a(0)}, i64 ${a(1)})`);
        return;
      case "abs": {
        if (typeOf(instr.args[0]) === "f64") {
          b.emit(`  ${res} = call double @fabs(double ${a(0)})`);
        } else {
          const neg = b.temp();
          b.emit(`  ${neg} = sub i64 0, ${a(0)}`);
          const cond = b.temp();
          b.emit(`  ${cond} = icmp slt i64 ${a(0)}, 0`);
          b.emit(`  ${res} = select i1 ${cond}, i64 ${neg}, i64 ${a(0)}`);
        }
        return;
      }
      case "min": case "max": {
        const isMin = name === "min";
        const t = typeOf(instr.args[0]);
        const cond = b.temp();
        if (t === "f64") b.emit(`  ${cond} = fcmp ${isMin ? "olt" : "ogt"} double ${a(0)}, ${a(1)}`);
        else b.emit(`  ${cond} = icmp ${isMin ? "slt" : "sgt"} i64 ${a(0)}, ${a(1)}`);
        b.emit(`  ${res} = select i1 ${cond}, ${llType(t)} ${a(0)}, ${llType(t)} ${a(1)}`);
        return;
      }
      case "send": case "recv": case "join": case "dup": case "chan_create":
        throw new KryptonError(`${name} concurrency is not supported by the LLVM backend yet; use --backend c`, instr.loc.line, instr.loc.column, "KRY3102");
      case "drop": {
        const t = instr.resultType ?? typeOf(instr.args[0]);
        const scratch = b.temp();
        // Scratch allocas are hoisted in genFunction; for the
        // hand-written builtin form, allocate inline once here via
        // a named alloca in the current block (KIR lowering itself
        // emits the drop opcode, handled in genFunction).
        b.emit(`  ${scratch} = alloca ${llType(t)}`);
        b.emit(`  store ${llType(t)} ${a(0)}, ptr ${scratch}`);
        this.emitDropValue(b, t, scratch);
        return;
      }
      case "enum_name": {
        const e = underlyingType(typeOf(instr.args[0])).slice(5);
        const ptr = this.enumNameOperand(b, a(0), e);
        const len = b.temp();
        b.emit(`  ${len} = call i64 @strlen(ptr ${ptr})`);
        const s0 = b.temp();
        b.emit(`  ${s0} = insertvalue %kr_string zeroinitializer, ptr ${ptr}, 0`);
        b.emit(`  ${res} = insertvalue %kr_string ${s0}, i64 ${len}, 1`);
        return;
      }
      case "isSome": case "isOk": case "isNone": case "isErr": {
        const want = name === "isSome" || name === "isOk" ? 1 : 0;
        const tag = b.temp();
        b.emit(`  ${tag} = extractvalue ${llType(typeOf(instr.args[0]))} ${a(0)}, 0`);
        b.emit(`  ${res} = icmp eq i64 ${tag}, ${want}`);
        return;
      }
      case "unwrapOr": {
        const info = this.structs.get(underlyingType(typeOf(instr.args[0])).slice(7));
        const idx = info ? Math.max(0, info.fields.findIndex((f) => f.name === "value")) : 0;
        const pidx = info && info.fields[idx]?.name === "value" ? idx : Math.max(0, info?.fields.findIndex((f) => f.name === "ok") ?? 0);
        const ptype = info?.fields[pidx].type ?? "i64";
        const tag = b.temp();
        b.emit(`  ${tag} = extractvalue ${llType(typeOf(instr.args[0]))} ${a(0)}, 0`);
        const isSomeT = b.temp();
        b.emit(`  ${isSomeT} = icmp eq i64 ${tag}, 1`);
        const payload = b.temp();
        b.emit(`  ${payload} = extractvalue ${llType(typeOf(instr.args[0]))} ${a(0)}, ${pidx}`);
        b.emit(`  ${res} = select i1 ${isSomeT}, ${llType(ptype)} ${payload}, ${llType(ptype)} ${a(1)}`);
        return;
      }
      case "checkrange": {
        const [lo, hi] = (instr.constValue ?? "0,0").split(",");
        b.emit(`  ${res} = call i64 @kr_check_i64_range(i64 ${a(0)}, i64 ${lo}, i64 ${hi})`);
        return;
      }
      default:
        throw new Error(`internal error: unhandled KIR builtin '${name}' in LLVM emitter`);
    }
    void op;
  }
}

/** Normalize a JS-rendered f64 literal to LLVM's accepted form
 *  (a decimal point is required before any exponent). */
function llvmF64(raw: string): string {
  if (/^[+-]?\d+$/.test(raw)) return `${raw}.0`;
  const e = raw.indexOf("e");
  if (e > 0 && !raw.slice(0, e).includes(".")) return `${raw.slice(0, e)}.0${raw.slice(e)}`;
  return raw;
}

/** LLVM constant-string byte escapes: printable bytes as-is except
 *  quote/backslash, everything else as two-digit hex. */
function llvmBytes(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    if (b === 0x22) out += "\\22";
    else if (b === 0x5c) out += "\\5C";
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b);
    else out += "\\" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/**
 * Emit LLVM IR for a verified KIR module. `profile` mirrors the
 * AST backend: "standard" declares sha256 from
 * runtime/krypton_runtime.c; "minimal" links no runtime objects.
 */
export function emitLLVMFromKir(mod: KirModule, profile: "minimal" | "standard" = "standard"): string {
  const gen = new KirLLVMModule(mod, profile);
  const fnText = mod.functions.flatMap((fn) => gen.genFunction(fn));
  const header = [
    "; Krypton (Stage 5) LLVM IR from verified KIR (opaque pointers; requires LLVM 15+)",
    "declare i32 @printf(ptr, ...)",
    "declare i32 @memcmp(ptr, ptr, i64)",
    "declare i64 @fwrite(ptr, i64, i64, ptr)",
    "declare i32 @putchar(i32)",
    "declare ptr @malloc(i64)",
    "declare void @free(ptr)",
    "declare i64 @strlen(ptr)",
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
  const mainText = [
    "define i32 @main() {",
    "entry:",
    "  call void @__kir_main()",
    "  ret i32 0",
    "}",
  ];
  return [
    ...header,
    ...fnText,
    ...(fnText.length ? [""] : []),
    ...helpers,
    ...(helpers.length ? [""] : []),
    ...dropHelpers,
    ...(dropHelpers.length ? [""] : []),
    ...mainText,
    "",
  ].join("\n");
}
