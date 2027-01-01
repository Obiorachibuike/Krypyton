import { Expr, FunctionDecl, Program, ResolvedType, Statement } from "./ast";
import { arrayElemType, arrayLenOf, checkProgram, isArrayType, refInfo, underlyingType } from "./semantic";

/**
 * C11 backend for Krypton v0.4. See BACKENDS.md.
 *
 * Structs become C structs, unit enums become C enums (tag = variant
 * index, exactly like the LLVM backend), references become C
 * pointers (shared references point at `const` pointees), and places
 * (variables, fields, dereferences) map onto C lvalues directly.
 * The min/max/abs helpers are emitted as static inline functions in
 * the generated file, so they work in the minimal runtime profile;
 * only sha256 needs runtime/krypton_runtime.c (standard profile).
 */

/** Deterministic C type name for a resolved array type `arr:<elem>:<len>`. */
function sanitizeType(t: ResolvedType): string {
  const r = refInfo(t);
  if (r) return `${r.mutable ? "refmut" : "ref"}_${sanitizeType(r.inner)}`;
  if (t.startsWith("arr:")) return arrTypeName(t).slice("kr_arr_".length);
  return t.replace(/[^A-Za-z0-9]/g, "_");
}

function arrTypeName(t: ResolvedType): string {
  return `kr_arr_${sanitizeType(arrayElemType(t))}_${arrayLenOf(t)}`;
}

function pointeeBase(t: ResolvedType): string {
  switch (t) {
    case "i64": return "long long";
    case "f64": return "double";
    case "string": return "kr_string";
    case "bool": return "bool";
    default:
      if (t.startsWith("struct:")) return `kr_struct_${t.slice(7)}`;
      if (t.startsWith("enum:")) return `kr_enum_${t.slice(5)}`;
      if (t.startsWith("chan:")) return `kr_chan_${t.slice(5)} *`;
      if (t === "task") return "kr_task *";
      if (t.startsWith("arr:")) return arrTypeName(t);
      return "void";
  }
}

function cType(t: ResolvedType): string {
  const r = refInfo(t);
  if (r) {
    const base = pointeeBase(r.inner);
    return r.mutable ? `${base} *` : `const ${base} *`;
  }
  return pointeeBase(t);
}

function resolveRawType(raw: string, structs: Set<string>, enums: Set<string>): ResolvedType {
  const r = refInfo(raw);
  const base = r ? r.inner : raw;
  const arrMatch = /^\[(.+);\s*(\d+)\]$/.exec(base);
  if (arrMatch) {
    const elem = resolveRawType(arrMatch[1], structs, enums);
    return r ? `${r.mutable ? "&mut " : "&"}arr:${elem}:${arrMatch[2]}` : `arr:${elem}:${arrMatch[2]}`;
  }
  let resolved: string;
  if (base === "number") resolved = "i64";
  else if (structs.has(base)) resolved = `struct:${base}`;
  else if (enums.has(base)) resolved = `enum:${base}`;
  else if (/^chan<(.+)>$/.test(base)) resolved = `chan:${/^chan<(.+)>$/.exec(base)![1]}`;
  else if (base === "task") resolved = "task";
  else resolved = base;
  return r ? `${r.mutable ? "&mut " : "&"}${resolved}` : resolved;
}

interface Operand { code: string; type: ResolvedType; }
interface Slot { varName: string; type: ResolvedType; }

function cStringLiteral(value: string): string {
  const bytes = new TextEncoder().encode(value);
  return '"' + Array.from(bytes, (b) => "\\" + b.toString(8).padStart(3, "0")).join("") + '"';
}

class CBuilder {
  lines: string[] = [];
  scopes: Map<string, Slot>[] = [new Map()];
  private varCounter = 0;
  private matchCounter = 0;
  returnType: ResolvedType = "void";

  freshVar(name: string): string {
    return `kr_v_${name}_${this.varCounter++}`;
  }

  freshMatchVar(): string {
    return `kr_m_${this.matchCounter++}`;
  }

  emit(line: string): void { this.lines.push(line); }

  pushScope(): void { this.scopes.push(new Map()); }
  popScope(): void { this.scopes.pop(); }
  bind(name: string, slot: Slot): void { this.scopes[this.scopes.length - 1].set(name, slot); }

  tryLookup(name: string): Slot | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i].get(name);
      if (s) return s;
    }
    return undefined;
  }

  lookup(name: string): Slot {
    const s = this.tryLookup(name);
    if (!s) throw new Error(`internal error: unbound variable ${name} in C emitter`);
    return s;
  }

  declare(name: string, type: ResolvedType, initCode: string): void {
    const varName = this.freshVar(name);
    this.emit(`  ${cType(type)} ${varName} = ${initCode};`);
    this.bind(name, { varName, type });
  }
}

/**
 * Thread-safe unbounded FIFO channel for one element type.
 * send never blocks (the queue grows); recv blocks on a condition
 * variable while empty. Channels are never freed in generated code
 * (like other heap values in the v0.3 C backend, they leak); `dup`
 * is a plain pointer copy, which is sound precisely because handles
 * are never freed or mutated through the pointer.
 */
function chanImplLines(elem: string): string[] {
  const ct = elem === "i64" ? "long long" : elem === "f64" ? "double" : "bool";
  return [
    `typedef struct kr_chan_${elem} { pthread_mutex_t mu; pthread_cond_t not_empty; ${ct} *data; size_t head; size_t count; size_t cap; } kr_chan_${elem};`,
    `static kr_chan_${elem} *kr_chan_new_${elem}(void) {`,
    `  kr_chan_${elem} *ch = (kr_chan_${elem} *)malloc(sizeof(kr_chan_${elem}));`,
    `  pthread_mutex_init(&ch->mu, NULL);`,
    `  pthread_cond_init(&ch->not_empty, NULL);`,
    `  ch->cap = 16; ch->head = 0; ch->count = 0;`,
    `  ch->data = (${ct} *)malloc(sizeof(${ct}) * ch->cap);`,
    `  return ch;`,
    `}`,
    `static void kr_chan_send_${elem}(kr_chan_${elem} *ch, ${ct} v) {`,
    `  pthread_mutex_lock(&ch->mu);`,
    `  if (ch->count == ch->cap) {`,
    `    size_t ncap = ch->cap * 2;`,
    `    ${ct} *nd = (${ct} *)malloc(sizeof(${ct}) * ncap);`,
    `    for (size_t i = 0; i < ch->count; i++) nd[i] = ch->data[(ch->head + i) % ch->cap];`,
    `    free(ch->data); ch->data = nd; ch->cap = ncap; ch->head = 0;`,
    `  }`,
    `  ch->data[(ch->head + ch->count) % ch->cap] = v;`,
    `  ch->count++;`,
    `  pthread_cond_signal(&ch->not_empty);`,
    `  pthread_mutex_unlock(&ch->mu);`,
    `}`,
    `static ${ct} kr_chan_recv_${elem}(kr_chan_${elem} *ch) {`,
    `  pthread_mutex_lock(&ch->mu);`,
    `  while (ch->count == 0) pthread_cond_wait(&ch->not_empty, &ch->mu);`,
    `  ${ct} v = ch->data[ch->head];`,
    `  ch->head = (ch->head + 1) % ch->cap;`,
    `  ch->count--;`,
    `  pthread_mutex_unlock(&ch->mu);`,
    `  return v;`,
    `}`,
    ``,
  ];
}

/**
 * Inline length-aware string runtime (v0.5.1). Strings are
 * (pointer, byte-length) pairs — never NUL-terminated C strings — so
 * embedded NUL bytes survive every operation. Concatenation buffers
 * are malloc'ed and not freed yet (documented limitation;
 * deterministic drop/free is a later milestone); indexing/slicing
 * return zero-copy views into the source buffer, which is safe
 * under the current no-free regime because strings are immutable.
 * Out-of-range code-point indices abort with a diagnostic.
 */
function stringRuntimeLines(): string[] {
  return [
    "static inline size_t kr_utf8_consumed(const char *p, size_t remaining) {",
    "  unsigned char c = (unsigned char)p[0];",
    "  size_t n = c < 0x80 ? 1 : (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : (c & 0xF8) == 0xF0 ? 4 : 1;",
    "  return n <= remaining ? n : remaining;",
    "}",
    "static inline kr_string kr_str_concat(kr_string a, kr_string b) {",
    "  kr_string r;",
    "  char *buf = (char *)malloc(a.len + b.len + 1);",
    "  if (!buf) { fprintf(stderr, \"Krypton runtime error: out of memory\\n\"); abort(); }",
    "  memcpy(buf, a.ptr, a.len);",
    "  memcpy(buf + a.len, b.ptr, b.len);",
    "  buf[a.len + b.len] = '\\0';",
    "  r.ptr = buf; r.len = a.len + b.len;",
    "  return r;",
    "}",
    "static inline int kr_str_eq(kr_string a, kr_string b) {",
    "  return a.len == b.len && (a.len == 0 || memcmp(a.ptr, b.ptr, a.len) == 0);",
    "}",
    "static inline long long kr_str_chars(kr_string s) {",
    "  long long count = 0; size_t off = 0;",
    "  while (off < s.len) { off += kr_utf8_consumed(s.ptr + off, s.len - off); count++; }",
    "  return count;",
    "}",
    "static inline kr_string kr_str_at(kr_string s, long long idx) {",
    "  long long cur = 0; size_t off = 0;",
    "  while (off < s.len) {",
    "    size_t n = kr_utf8_consumed(s.ptr + off, s.len - off);",
    "    if (cur == idx) { kr_string r; r.ptr = s.ptr + off; r.len = n; return r; }",
    "    off += n; cur++;",
    "  }",
    "  fprintf(stderr, \"Krypton runtime error: string index out of bounds\\n\");",
    "  abort();",
    "}",
    "static inline kr_string kr_str_slice(kr_string s, long long start, long long end) {",
    "  long long total = kr_str_chars(s);",
    "  if (start < 0 || end < start || end > total) {",
    "    fprintf(stderr, \"Krypton runtime error: string slice out of bounds\\n\");",
    "    abort();",
    "  }",
    "  size_t offA = 0, offB = 0; long long cur = 0;",
    "  while (offA < s.len && cur < start) { offA += kr_utf8_consumed(s.ptr + offA, s.len - offA); cur++; }",
    "  offB = offA; cur = start;",
    "  while (offB < s.len && cur < end) { offB += kr_utf8_consumed(s.ptr + offB, s.len - offB); cur++; }",
    "  { kr_string r; r.ptr = s.ptr + offA; r.len = offB - offA; return r; }",
    "}",
    "",
  ];
}

class CModule {
  sigs = new Map<string, { params: { name: string; type: ResolvedType }[]; returnType: ResolvedType }>();
  structs = new Map<string, { name: string; fields: { name: string; type: ResolvedType }[] }>();
  enums = new Map<string, { name: string; variants: string[] }>();
  /** Channel element types used by the program (i64/f64/bool only; the checker enforces this). */
  chanElems = new Set<string>();
  usesTask = false;
  usesJoin = false;
  /** Per-spawn-site trampolines, emitted after the function prototypes. */
  trampolines: string[] = [];
  /** Distinct resolved array types needing a typedef (collected during generation). */
  arrayTypes = new Set<ResolvedType>();
  private spawnCounter = 0;

  registerTypes(program: Program): void {
    const structNames = new Set(program.structs.map((s) => s.name));
    const enumNames = new Set(program.enums.map((e) => e.name));
    for (const e of program.enums) this.enums.set(e.name, { name: e.name, variants: e.variants.map((v) => v.name) });
    for (const s of program.structs) {
      this.structs.set(s.name, {
        name: s.name,
        fields: s.fields.map((f) => ({ name: f.name, type: resolveRawType(f.type.name, structNames, enumNames) })),
      });
    }
    for (const fn of program.functions) {
      this.sigs.set(fn.name, {
        params: fn.params.map((p) => ({ name: p.name, type: resolveRawType(p.type.name, structNames, enumNames) })),
        returnType: resolveRawType(fn.returnType.name, structNames, enumNames),
      });
    }
    this.scanConcurrency(program);
    for (const s of this.structs.values()) for (const f of s.fields) this.noteArrayType(f.type);
    for (const sig of this.sigs.values()) {
      for (const p of sig.params) this.noteArrayType(p.type);
      this.noteArrayType(sig.returnType);
    }
  }

  /** Record an array type (and nested array element types) for typedef emission. */
  noteArrayType(t: ResolvedType): void {
    const u = underlyingType(t);
    if (!u.startsWith("arr:") || this.arrayTypes.has(u)) return;
    this.arrayTypes.add(u);
    this.noteArrayType(arrayElemType(u));
  }

  /** Record which channel implementations and task helpers the program needs. */
  private scanConcurrency(program: Program): void {
    const noteType = (raw: string): void => {
      const base = raw.replace(/^(&mut |&)/, "");
      const m = /^chan<(.+)>$/.exec(base);
      if (m) this.chanElems.add(m[1]);
      if (base === "task") this.usesTask = true;
    };
    for (const s of program.structs) for (const f of s.fields) noteType(f.type.name);
    for (const fn of program.functions) {
      for (const p of fn.params) noteType(p.type.name);
      noteType(fn.returnType.name);
    }
    const walkExpr = (e: Expr): void => {
      switch (e.kind) {
        case "chanCreate": this.chanElems.add(e.elem); break;
        case "spawn": this.usesTask = true; for (const a of e.args) walkExpr(a); break;
        case "call":
          if (e.callee === "join") this.usesJoin = true;
          for (const a of e.args) walkExpr(a);
          break;
        case "unary": walkExpr(e.operand); break;
        case "reference": walkExpr(e.operand); break;
        case "field": walkExpr(e.object); break;
        case "index": walkExpr(e.object); walkExpr(e.index); break;
        case "arrayLiteral": for (const el of e.elements) walkExpr(el); break;
        case "binary": walkExpr(e.left); walkExpr(e.right); break;
        case "structLiteral": for (const f of e.fields) walkExpr(f.value); break;
        default: break;
      }
    };
    const walkStmts = (list: Statement[]): void => {
      for (const s of list) {
        switch (s.kind) {
          case "declaration": walkExpr(s.value); break;
          case "say": walkExpr(s.value); break;
          case "assignment": walkExpr(s.target); walkExpr(s.value); break;
          case "expression": walkExpr(s.value); break;
          case "if": walkExpr(s.condition); walkStmts(s.thenBranch); if (s.elseBranch) walkStmts(s.elseBranch); break;
          case "while": walkExpr(s.condition); walkStmts(s.body); break;
          case "return": if (s.value) walkExpr(s.value); break;
          case "match": walkExpr(s.subject); for (const a of s.arms) walkStmts(a.body); break;
          case "block": walkStmts(s.statements); break;
        }
      }
    };
    walkStmts(program.statements);
    for (const fn of program.functions) walkStmts(fn.body);
  }

  /** Channel implementations and the task handle (emitted before prototypes). */
  concurrencyTypeDefs(): string[] {
    const lines: string[] = [];
    for (const elem of ["i64", "f64", "bool"] as const) {
      if (this.chanElems.has(elem)) lines.push(...chanImplLines(elem));
    }
    if (this.usesTask || this.usesJoin) {
      lines.push("typedef struct kr_task { pthread_t th; } kr_task;");
      if (this.usesJoin) lines.push("static void kr_task_join(kr_task *t) { pthread_join(t->th, NULL); }");
      lines.push("");
    }
    return lines;
  }

  convert(operand: Operand, target: ResolvedType): Operand {
    this.noteArrayType(operand.type);
    this.noteArrayType(target);
    if (operand.type === target) return operand;
    if (target === "f64" && operand.type === "i64") return { code: `(double)(${operand.code})`, type: "f64" };
    if (target === "i64" && operand.type === "f64") return { code: `(long long)(${operand.code})`, type: "i64" };
    return operand;
  }

  private fieldType(structType: ResolvedType, field: string): ResolvedType {
    const info = this.structs.get(underlyingType(structType).slice(7))!;
    return info.fields.find((f) => f.name === field)!.type;
  }

  private isPlaceExpr(expr: Expr): boolean {
    switch (expr.kind) {
      case "variable": return true;
      case "field": return this.isPlaceExpr(expr.object);
      case "index": return this.isPlaceExpr(expr.object);
      case "unary": return expr.operator === "*";
      default: return false;
    }
  }

  /** C lvalue for a place expression. */
  genPlace(b: CBuilder, expr: Expr): Operand {
    switch (expr.kind) {
      case "variable": {
        const slot = b.lookup(expr.name);
        return { code: slot.varName, type: slot.type };
      }
      case "index": {
        const parent = this.genPlace(b, expr.object);
        const idx = this.convert(this.genExpr(b, expr.index), "i64");
        const arrT = underlyingType(parent.type);
        const base = refInfo(parent.type) ? `(${parent.code})->v` : `(${parent.code}).v`;
        return {
          code: `(${base}[kr_bounds_idx(${idx.code}, ${arrayLenOf(arrT)}ULL)])`,
          type: arrayElemType(arrT),
        };
      }
      case "field": {
        const parent = this.genPlace(b, expr.object);
        const ft = this.fieldType(parent.type, expr.name);
        return refInfo(parent.type)
          ? { code: `((${parent.code})->${expr.name})`, type: ft }
          : { code: `((${parent.code}).${expr.name})`, type: ft };
      }
      case "unary": {
        const op = this.genExpr(b, expr.operand);
        const r = refInfo(op.type)!;
        return { code: `(*(${op.code}))`, type: r.inner };
      }
      default:
        throw new Error("internal error: genPlace on a non-place in C emitter");
    }
  }

  genExpr(b: CBuilder, expr: Expr): Operand {
    switch (expr.kind) {
      case "number":
        return expr.isFloat
          ? { code: expr.raw, type: "f64" }
          : { code: expr.raw.endsWith("LL") ? expr.raw : `${expr.raw}LL`, type: "i64" };
      case "string": return { code: `(kr_string){ ${cStringLiteral(expr.value)}, ${new TextEncoder().encode(expr.value).length} }`, type: "string" };
      case "bool": return { code: expr.value ? "true" : "false", type: "bool" };
      case "variable": {
        const slot = b.lookup(expr.name);
        return { code: slot.varName, type: slot.type };
      }
      case "field": return this.genField(b, expr);
      case "index": {
        const obj = this.genExpr(b, expr.object);
        const idx = this.convert(this.genExpr(b, expr.index), "i64");
        const under = underlyingType(obj.type);
        if (under === "string") {
          return { code: `kr_str_at(${this.stringOperand(obj)}, ${idx.code})`, type: "string" };
        }
        const arrT = under;
        this.noteArrayType(arrT);
        const base = refInfo(obj.type) ? `(${obj.code})->v` : `(${obj.code}).v`;
        return {
          code: `(${base}[kr_bounds_idx(${idx.code}, ${arrayLenOf(arrT)}ULL)])`,
          type: arrayElemType(arrT),
        };
      }
      case "arrayLiteral": {
        const first = this.genExpr(b, expr.elements[0]);
        const elemT = first.type;
        const arrT: ResolvedType = `arr:${elemT}:${expr.elements.length}`;
        this.noteArrayType(arrT);
        const parts = [first, ...expr.elements.slice(1).map((e) => this.genExpr(b, e))]
          .map((op) => this.convert(op, elemT).code);
        return { code: `(${arrTypeName(arrT)}){ .v = { ${parts.join(", ")} } }`, type: arrT };
      }
      case "reference": {
        const place = this.genPlace(b, expr.operand);
        return { code: `&(${place.code})`, type: `${expr.mutable ? "&mut " : "&"}${place.type}` };
      }
      case "structLiteral": {
        const info = this.structs.get(expr.typeName)!;
        const parts = expr.fields.map((f) => {
          const ft = info.fields.find((df) => df.name === f.name)!.type;
          const v = this.convert(this.genExpr(b, f.value), ft);
          return `.${f.name} = ${v.code}`;
        });
        return { code: `(kr_struct_${info.name}){ ${parts.join(", ")} }`, type: `struct:${info.name}` };
      }
      case "unary": {
        if (expr.operator === "*") {
          return this.genPlace(b, expr);
        }
        const v = this.genExpr(b, expr.operand);
        return expr.operator === "!"
          ? { code: `(!(${v.code}))`, type: "bool" }
          : { code: `(-(${v.code}))`, type: v.type };
      }
      case "binary": return this.genBinary(b, expr);
      case "call": return this.genCall(b, expr);
      case "spawn": return this.genSpawn(b, expr);
      case "chanCreate": return { code: `kr_chan_new_${expr.elem}()`, type: `chan:${expr.elem}` };
    }
  }

  private genField(b: CBuilder, expr: Extract<Expr, { kind: "field" }>): Operand {
    if (expr.object.kind === "variable" && this.enums.has(expr.object.name) && !b.tryLookup(expr.object.name)) {
      return { code: `KR_${expr.object.name}_${expr.name}`, type: `enum:${expr.object.name}` };
    }
    if (this.isPlaceExpr(expr.object)) {
      return this.genPlace(b, expr);
    }
    const obj = this.genExpr(b, expr.object);
    const ft = this.fieldType(obj.type, expr.name);
    return refInfo(obj.type)
      ? { code: `((${obj.code})->${expr.name})`, type: ft }
      : { code: `((${obj.code}).${expr.name})`, type: ft };
  }

  private genBinary(b: CBuilder, expr: Extract<Expr, { kind: "binary" }>): Operand {
    const l = this.genExpr(b, expr.left);
    const r = this.genExpr(b, expr.right);
    const op = expr.operator;
    if (op === "&&" || op === "||") {
      return { code: `((${l.code}) ${op} (${r.code}))`, type: "bool" };
    }
    if (op === "==" || op === "!=") {
      if (underlyingType(l.type) === "string" && underlyingType(r.type) === "string") {
        const eq = `kr_str_eq(${this.stringOperand(l)}, ${this.stringOperand(r)})`;
        return { code: op === "==" ? eq : `!(${eq})`, type: "bool" };
      }
      if (l.type === "bool" && r.type === "bool") {
        return { code: `((${l.code}) ${op} (${r.code}))`, type: "bool" };
      }
      if (l.type.startsWith("enum:") && l.type === r.type) {
        return { code: `((${l.code}) ${op} (${r.code}))`, type: "bool" };
      }
      const target: ResolvedType = l.type === "f64" || r.type === "f64" ? "f64" : "i64";
      const a = this.convert(l, target), c = this.convert(r, target);
      return { code: `((${a.code}) ${op} (${c.code}))`, type: "bool" };
    }
    if (op === "+" && underlyingType(l.type) === "string" && underlyingType(r.type) === "string") {
      return { code: `kr_str_concat(${this.stringOperand(l)}, ${this.stringOperand(r)})`, type: "string" };
    }
    const target: ResolvedType = l.type === "f64" || r.type === "f64" ? "f64" : "i64";
    const a = this.convert(l, target), c = this.convert(r, target);
    const type: ResolvedType = op === "<" || op === "<=" || op === ">" || op === ">=" ? "bool" : target;
    return { code: `((${a.code}) ${op} (${c.code}))`, type };
  }

  /** C code for a string operand, dereferencing through a reference if needed. */
  private stringOperand(op: Operand): string {
    return refInfo(op.type) ? `(*(${op.code}))` : op.code;
  }

  private stringArg(args: Operand[]): Operand {
    return { code: this.stringOperand(args[0]), type: "string" };
  }

  /**
   * spawn lowers to a heap task handle + pthread_create through a
   * per-site trampoline. Arguments are evaluated in the spawner and
   * packed by value (the checker has already rejected references and
   * transferred moved values), so the new thread never touches
   * spawner-owned storage. The argument pack is leaked after the
   * task finishes (consistent with other heap values in v0.3).
   */
  private genSpawn(b: CBuilder, expr: Extract<Expr, { kind: "spawn" }>): Operand {
    const sig = this.sigs.get(expr.name);
    if (!sig) throw new Error(`internal error: unknown spawn target ${expr.name} in C emitter`);
    const args = expr.args.map((a) => this.genExpr(b, a));
    const id = this.spawnCounter++;
    const rendered = args.map((a, i) => this.convert(a, sig.params[i].type).code);
    if (args.length === 0) {
      this.trampolines.push(
        `static void *kr_spawn_${id}(void *p) { (void)p; kr_fn_${expr.name}(); return NULL; }`,
        `static kr_task *kr_spawn_start_${id}(void) { kr_task *t = (kr_task *)malloc(sizeof(kr_task)); pthread_create(&t->th, NULL, kr_spawn_${id}, NULL); return t; }`,
      );
      return { code: `kr_spawn_start_${id}()`, type: "task" };
    }
    const fields = sig.params.map((p, i) => `${cType(p.type)} a${i};`).join(" ");
    const packParams = sig.params.map((p, i) => `${cType(p.type)} a${i}`).join(", ");
    const packAssign = sig.params.map((_, i) => `a->a${i} = a${i};`).join(" ");
    const callArgs = sig.params.map((_, i) => `a->a${i}`).join(", ");
    this.trampolines.push(
      `typedef struct kr_spawnargs_${id} { ${fields} } kr_spawnargs_${id};`,
      `static void *kr_pack_${id}(${packParams}) { kr_spawnargs_${id} *a = (kr_spawnargs_${id} *)malloc(sizeof(kr_spawnargs_${id})); ${packAssign} return a; }`,
      `static void *kr_spawn_${id}(void *p) { kr_spawnargs_${id} *a = (kr_spawnargs_${id} *)p; kr_fn_${expr.name}(${callArgs}); return NULL; }`,
      `static kr_task *kr_spawn_start_${id}(void *p) { kr_task *t = (kr_task *)malloc(sizeof(kr_task)); pthread_create(&t->th, NULL, kr_spawn_${id}, p); return t; }`,
    );
    return { code: `kr_spawn_start_${id}(kr_pack_${id}(${rendered.join(", ")}))`, type: "task" };
  }

  private genCall(b: CBuilder, expr: Extract<Expr, { kind: "call" }>): Operand {
    const name = expr.callee;
    const args = expr.args.map((a) => this.genExpr(b, a));
    switch (name) {
      case "len": {
        if (isArrayType(args[0].type)) {
          return { code: `${arrayLenOf(underlyingType(args[0].type))}LL`, type: "i64" };
        }
        return { code: `(long long)${this.stringArg(args).code}.len`, type: "i64" };
      }
      case "chars":
        return { code: `kr_str_chars(${this.stringArg(args).code})`, type: "i64" };
      case "slice": {
        if (args.length === 3) {
          return { code: `kr_str_slice(${this.stringArg(args).code}, ${args[1].code}, ${args[2].code})`, type: "string" };
        }
        // Materialise once: the end index needs the same evaluation.
        const tmp = b.freshVar("slice_src");
        b.emit(`  kr_string ${tmp} = ${this.stringArg(args).code};`);
        return { code: `kr_str_slice(${tmp}, ${args[1].code}, kr_str_chars(${tmp}))`, type: "string" };
      }
      case "sha256": return { code: `kr_sha256_hex(${this.stringArg(args).code})`, type: "string" };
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
      case "send": {
        const elem = args[0].type.slice(5);
        return { code: `kr_chan_send_${elem}(${args[0].code}, ${this.convert(args[1], elem).code})`, type: "void" };
      }
      case "recv": {
        const elem = args[0].type.slice(5);
        return { code: `kr_chan_recv_${elem}(${args[0].code})`, type: elem };
      }
      case "join":
        return { code: `kr_task_join(${args[0].code})`, type: "void" };
      case "dup":
        return { code: args[0].code, type: args[0].type };
      default: {
        const sig = this.sigs.get(name);
        if (!sig) throw new Error(`internal error: unknown function ${name} in C emitter`);
        const rendered = args.map((a, i) => this.convert(a, sig.params[i].type).code);
        const code = `kr_fn_${name}(${rendered.join(", ")})`;
        return { code, type: sig.returnType };
      }
    }
  }

  genBlock(b: CBuilder, stmts: Statement[]): void {
    b.pushScope();
    for (const stmt of stmts) this.genStatement(b, stmt);
    b.popScope();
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
        if (underlyingType(v.type) === "string") {
          // Materialise once, then write the exact byte length
          // (embedded NULs are data, never terminators).
          const tmp = b.freshVar("say_str");
          b.emit(`  kr_string ${tmp} = ${this.stringOperand(v)};`);
          b.emit(`  fwrite(${tmp}.ptr, 1, ${tmp}.len, stdout);`);
          b.emit(`  putchar('\\n');`);
        }
        else if (v.type === "f64") b.emit(`  printf("%g\\n", ${v.code});`);
        else if (v.type === "bool") b.emit(`  printf("%s\\n", (${v.code}) ? "true" : "false");`);
        else if (v.type.startsWith("enum:")) b.emit(`  printf("%s\\n", kr_enum_name_${v.type.slice(5)}(${v.code}));`);
        else b.emit(`  printf("%lld\\n", ${v.code});`);
        return;
      }
      case "assignment": {
        const place = this.genPlace(b, stmt.target);
        if (stmt.operator === "=") {
          const v = this.genExpr(b, stmt.value);
          b.emit(`  ${place.code} = ${this.convert(v, place.type).code};`);
        } else {
          const rhs = this.genExpr(b, stmt.value);
          if (stmt.operator === "+=" && underlyingType(place.type) === "string" && underlyingType(rhs.type) === "string") {
            b.emit(`  ${place.code} = kr_str_concat(${this.stringOperand(place)}, ${this.stringOperand(rhs)});`);
          } else {
            const op = stmt.operator.slice(0, -1);
            const target: ResolvedType = place.type === "f64" || rhs.type === "f64" ? "f64" : "i64";
            const current: Operand = { code: place.code, type: place.type };
            const a = this.convert(current, target), c = this.convert(rhs, target);
            b.emit(`  ${place.code} = ((${a.code}) ${op} (${c.code}));`);
          }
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
        b.emit("  {");
        this.genBlock(b, stmt.statements);
        b.emit("  }");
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
      case "match": {
        const subject = this.genExpr(b, stmt.subject);
        const enumName = subject.type.slice(5);
        const tmp = b.freshMatchVar();
        b.emit(`  ${cType(subject.type)} ${tmp} = ${subject.code};`);
        stmt.arms.forEach((arm, i) => {
          const kw = i === 0 ? "if" : "else if";
          if (arm.pattern === null) {
            b.emit(`  else {`);
          } else {
            b.emit(`  ${kw} (${tmp} == KR_${arm.pattern.enumName}_${arm.pattern.variant}) {`);
          }
          this.genBlock(b, arm.body);
          b.emit("  }");
        });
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
        return `${cType(p.type)} ${varName}`;
      }
      return cType(p.type);
    });
    return { text: `${cType(sig.returnType)} kr_fn_${fn.name}(${parts.length ? parts.join(", ") : "void"})`, paramVars };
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

  typeDefs(): string[] {
    const lines: string[] = [];
    for (const e of this.enums.values()) {
      const vars = e.variants.map((v, i) => `KR_${e.name}_${v} = ${i}`).join(", ");
      lines.push(`typedef enum { ${vars} } kr_enum_${e.name};`);
      const cases = e.variants.map((v) => `    case KR_${e.name}_${v}: return ${cStringLiteral(v)};`).join("\n");
      lines.push(`static inline const char *kr_enum_name_${e.name}(kr_enum_${e.name} v) {`);
      lines.push(`  switch (v) {`);
      lines.push(cases);
      lines.push(`    default: return "";`);
      lines.push(`  }`);
      lines.push(`}`);
    }
    // Struct and array typedefs in dependency order (fields/elements first).
    const doneStructs = new Set<string>();
    const doneArrays = new Set<string>();
    const visitType = (t: ResolvedType): void => {
      const u = underlyingType(t);
      if (u.startsWith("struct:")) {
        visitStruct(u.slice(7));
      } else if (u.startsWith("arr:")) {
        if (doneArrays.has(u)) return;
        doneArrays.add(u);
        const elem = arrayElemType(u);
        visitType(elem);
        lines.push(`typedef struct { ${cType(elem)} v[${arrayLenOf(u)}]; } ${arrTypeName(u)};`);
      }
    };
    const visitStruct = (name: string): void => {
      if (doneStructs.has(name)) return;
      doneStructs.add(name);
      const info = this.structs.get(name)!;
      for (const f of info.fields) visitType(f.type);
      const fields = info.fields.map((f) => `  ${cType(f.type)} ${f.name};`).join("\n");
      lines.push(`typedef struct {`);
      lines.push(fields);
      lines.push(`} kr_struct_${name};`);
    };
    for (const name of this.structs.keys()) visitStruct(name);
    for (const t of this.arrayTypes) visitType(t);
    return lines;
  }
}

export function emitC(program: Program, profile: "minimal" | "standard" = "standard"): string {
  checkProgram(program, { runtimeProfile: profile });
  const gen = new CModule();
  gen.registerTypes(program);
  const prototypes = program.functions.map((fn) => `${gen.fnSignature(fn, false).text};`);
  const definitions = program.functions.flatMap((fn) => gen.genFunction(fn));
  const main = gen.genMain(program);

  const header = [
    ...(profile === "standard"
      ? [
          "/* Krypton v0.5.1 generated C11. sha256 is declared here and implemented",
          "   in runtime/krypton_runtime.c (linked by the build command in the",
          "   standard profile). String and min/max/abs helpers are emitted inline. */",
        ]
      : [
          "/* Krypton v0.5.1 generated C11 (minimal runtime profile: no runtime objects",
          "   are linked; string and min/max/abs helpers are emitted inline). */",
        ]),
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    "#include <stdbool.h>",
    "#include <math.h>",
    ...(gen.chanElems.size > 0 || gen.usesTask || gen.usesJoin ? ["#include <pthread.h>"] : []),
    "typedef struct { const char *ptr; size_t len; } kr_string;",
    ...(profile === "standard" ? ["kr_string kr_sha256_hex(kr_string input);"] : []),
    "static inline long long kr_abs_i64(long long x) { return x < 0 ? -x : x; }",
    "static inline long long kr_min_i64(long long a, long long b) { return a < b ? a : b; }",
    "static inline long long kr_max_i64(long long a, long long b) { return a > b ? a : b; }",
    "static inline double kr_min_f64(double a, double b) { return a < b ? a : b; }",
    "static inline double kr_max_f64(double a, double b) { return a > b ? a : b; }",
    "static inline long long kr_bounds_idx(long long idx, unsigned long long len) {",
    "  if (idx < 0 || (unsigned long long)idx >= len) {",
    "    fprintf(stderr, \"Krypton runtime error: array index out of bounds\\n\");",
    "    abort();",
    "  }",
    "  return idx;",
    "}",
    "",
    ...stringRuntimeLines(),
    ...gen.concurrencyTypeDefs(),
    ...gen.typeDefs(),
    ...(gen.structs.size || gen.enums.size || gen.arrayTypes.size || gen.concurrencyTypeDefs().length ? [""] : []),
    ...prototypes,
    ...(prototypes.length ? [""] : []),
    ...gen.trampolines,
    ...(gen.trampolines.length ? [""] : []),
  ];
  return [...header, ...definitions, ...(definitions.length ? [""] : []), ...main, ""].join("\n");
}
