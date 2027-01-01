// Stage 5: C11 code generation from KIR.
//
// `emitCFromKir` consumes a verified KirModule (see kir.ts) and
// emits C11 with the same runtime conventions as the original
// AST-based C backend: kr_string {ptr, len, owned} triples,
// kr_struct_<Name> / kr_arr_<...> typedefs, per-struct drop
// helpers, inline channel implementations and spawn trampolines,
// and `kr_fn_<name>` function symbols. The emitted code is
// therefore interchangeable with the AST backend's output for
// linking purposes (runtime/krypton_runtime.c in the standard
// profile). KIR's slot/SSA form maps onto plain C variables:
// parameters are the incoming SSA values, slots and temporaries
// are predeclared locals, blocks become labels and branches goto.
import { ResolvedType } from "./ast";
import { KirFunction, KirInstr, KirModule } from "./kir";
import { arrayElemType, arrayLenOf, refInfo, underlyingType } from "./semantic";
import { chanImplLines, stringRuntimeLines } from "./cbackend";

function sanitize(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

function arrTypeName(t: ResolvedType): string {
  return `kr_arr_${sanitizeType(arrayElemType(t))}_${arrayLenOf(t)}`;
}

function sanitizeType(t: ResolvedType): string {
  const r = refInfo(t);
  if (r) return `${r.mutable ? "refmut" : "ref"}_${sanitizeType(r.inner)}`;
  if (t.startsWith("arr:")) return arrTypeName(t).slice("kr_arr_".length);
  return t.replace(/[^A-Za-z0-9]/g, "_");
}

function baseType(t: ResolvedType): string {
  switch (t) {
    case "i64": return "long long";
    case "f64": return "double";
    case "string": return "kr_string";
    case "bool": return "bool";
    case "void": return "void";
    default:
      if (t.startsWith("struct:")) return `kr_struct_${t.slice(7)}`;
      if (t.startsWith("enum:")) return `kr_enum_${t.slice(5)}`;
      if (t.startsWith("chan:")) return `kr_chan_${t.slice(5)} *`;
      if (t === "task") return "kr_task *";
      if (t.startsWith("arr:")) return arrTypeName(t);
      if (/^i64\[-?\d+,\s*-?\d+\]$/.test(t)) return "long long"; // defensive: KIR canonicalizes
      return "void";
  }
}

/** C type for a KIR ResolvedType (references become pointers;
 *  shared references point at const pointees, as in the AST backend). */
function cType(t: ResolvedType): string {
  const r = refInfo(t);
  if (r) {
    const base = baseType(r.inner);
    return r.mutable ? `${base} *` : `const ${base} *`;
  }
  return baseType(t);
}

function fnName(name: string): string {
  return `kr_fn_${sanitize(name)}`;
}

/** C string literal (with explicit length handled by the caller)
 *  for a JS string's exact UTF-8 bytes. */
function cBytesLiteral(value: string): { literal: string; len: number } {
  const bytes = new TextEncoder().encode(value);
  let out = '"';
  for (const b of bytes) {
    if (b === 0x22) out += '\\"';
    else if (b === 0x5c) out += "\\\\";
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b);
    else out += "\\" + b.toString(8).padStart(3, "0");
  }
  out += '"';
  return { literal: out, len: bytes.length };
}

class KirCModule {
  structs = new Map<string, { name: string; fields: { name: string; type: ResolvedType }[] }>();
  enums = new Map<string, { name: string; variants: string[] }>();
  sigs = new Map<string, KirFunction>();
  chanElems = new Set<string>();
  arrayTypes = new Set<ResolvedType>();
  usesTask = false;
  usesJoin = false;
  private spawnSites = new Map<KirInstr, number>();
  private dropCounter = 0;

  constructor(private mod: KirModule) {
    for (const s of mod.structs) this.structs.set(s.name, s);
    for (const e of mod.enums) this.enums.set(e.name, e);
    for (const fn of mod.functions) this.sigs.set(fn.name, fn);
    this.scan();
  }

  private noteType(t: ResolvedType | undefined): void {
    if (!t) return;
    const inner = refInfo(t)?.inner ?? t;
    if (inner.startsWith("chan:")) this.chanElems.add(inner.slice(5));
    if (inner === "task") this.usesTask = true;
    if (inner.startsWith("arr:")) {
      this.arrayTypes.add(inner);
      this.noteType(arrayElemType(inner));
    }
    if (inner.startsWith("struct:")) {
      const info = this.structs.get(inner.slice(7));
      if (info) for (const f of info.fields) this.noteType(f.type);
    }
  }

  private scan(): void {
    for (const fn of this.mod.functions) {
      this.noteType(fn.returnType);
      for (const p of fn.params) this.noteType(p.type);
      for (const block of fn.blocks) {
        for (const instr of block.instrs) {
          this.noteType(instr.resultType);
          this.noteType(instr.slotType);
          if (instr.op === "spawn") {
            this.spawnSites.set(instr, this.spawnSites.size);
            this.usesTask = true;
          }
          if (instr.op === "builtin" && instr.name === "join") this.usesJoin = true;
        }
      }
    }
  }

  // ---- type/copy/drop analysis over KIR types ----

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

  /** Destruction lines for one lvalue expression of type `type`. */
  private dropLines(type: ResolvedType, expr: string): string[] {
    if (!this.isDroppable(type)) return [];
    if (type === "string") return [`  kr_drop_string(&(${expr}));`];
    if (type.startsWith("struct:")) return [`  kr_drop_${type.slice(7)}(&(${expr}));`];
    if (type.startsWith("arr:")) {
      const elem = arrayElemType(type);
      const idx = `kr_drp_i${this.dropCounter++}`;
      const inner = this.dropLines(elem, `${expr}.v[${idx}]`);
      return [
        `  for (long long ${idx} = 0; ${idx} < ${arrayLenOf(type)}LL; ${idx}++) {`,
        ...inner,
        "  }",
      ];
    }
    return [];
  }

  /** Struct types transitively needing a drop helper (closed over
   *  droppable struct/array fields). */
  private dropStructs(): Set<string> {
    const needed = new Set<string>();
    const visit = (t: ResolvedType): void => {
      if (t.startsWith("arr:")) { visit(arrayElemType(t)); return; }
      if (!t.startsWith("struct:")) return;
      const name = t.slice(7);
      if (needed.has(name)) return;
      needed.add(name);
      const info = this.structs.get(name);
      if (info) for (const f of info.fields) if (this.isDroppable(f.type)) visit(f.type);
    };
    for (const fn of this.mod.functions) {
      for (const block of fn.blocks) {
        for (const instr of block.instrs) {
          if (instr.op === "drop") visit(instr.resultType ?? "");
        }
      }
    }
    return needed;
  }

  // ---- module-level emission ----

  typeDefs(): string[] {
    const lines: string[] = [];
    for (const e of this.mod.enums) {
      const vars = e.variants.map((v, i) => `KR_${e.name}_${v} = ${i}`).join(", ");
      lines.push(`typedef enum { ${vars} } kr_enum_${e.name};`);
      lines.push(`static inline const char *kr_enum_name_${e.name}(kr_enum_${e.name} v) {`);
      lines.push("  switch (v) {");
      for (const v of e.variants) lines.push(`    case KR_${e.name}_${v}: return "${v}";`);
      lines.push('    default: return "";');
      lines.push("  }");
      lines.push("}");
    }
    const doneStructs = new Set<string>();
    const doneArrays = new Set<string>();
    const visitType = (t: ResolvedType): void => {
      const u = underlyingType(t);
      if (u.startsWith("struct:")) visitStruct(u.slice(7));
      else if (u.startsWith("arr:")) {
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
      lines.push("typedef struct {");
      for (const f of info.fields) lines.push(`  ${cType(f.type)} ${f.name};`);
      lines.push(`} kr_struct_${name};`);
    };
    for (const name of this.structs.keys()) visitStruct(name);
    for (const t of this.arrayTypes) visitType(t);
    // Deterministic destruction helpers (Stage 3/5): prototypes
    // first, so field order and nesting never matter.
    const drops = this.dropStructs();
    for (const name of [...drops].sort()) {
      if (this.structs.has(name)) lines.push(`static void kr_drop_${name}(kr_struct_${name} *v);`);
    }
    for (const name of [...drops].sort()) {
      const info = this.structs.get(name);
      if (!info) continue;
      lines.push(`static void kr_drop_${name}(kr_struct_${name} *v) {`);
      for (const f of info.fields) lines.push(...this.dropLines(f.type, `v->${f.name}`));
      lines.push("}");
    }
    return lines;
  }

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

  private signature(fn: KirFunction): string {
    const params = fn.params.map((p) => `${cType(p.type)} v${p.value}`).join(", ");
    return `${cType(fn.returnType)} ${fnName(fn.name)}(${params === "" ? "void" : params})`;
  }

  prototypes(): string[] {
    return this.mod.functions.map((fn) => `${this.signature(fn)};`);
  }

  trampolines(): string[] {
    const lines: string[] = [];
    const sites = [...this.spawnSites.entries()].sort((a, b) => a[1] - b[1]);
    for (const [instr, id] of sites) {
      const target = this.sigs.get(instr.name ?? "")!;
      if (target.params.length === 0) {
        lines.push(`static void *kr_spawn_${id}(void *p) { (void)p; ${fnName(target.name)}(); return NULL; }`);
        lines.push(`static kr_task *kr_spawn_start_${id}(void) { kr_task *t = (kr_task *)malloc(sizeof(kr_task)); pthread_create(&t->th, NULL, kr_spawn_${id}, NULL); return t; }`);
        continue;
      }
      const fields = target.params.map((p, i) => `${cType(p.type)} a${i};`).join(" ");
      const packParams = target.params.map((p, i) => `${cType(p.type)} a${i}`).join(", ");
      const packAssign = target.params.map((_, i) => `a->a${i} = a${i};`).join(" ");
      const callArgs = target.params.map((_, i) => `a->a${i}`).join(", ");
      lines.push(`typedef struct kr_spawnargs_${id} { ${fields} } kr_spawnargs_${id};`);
      lines.push(`static void *kr_pack_${id}(${packParams}) { kr_spawnargs_${id} *a = (kr_spawnargs_${id} *)malloc(sizeof(kr_spawnargs_${id})); ${packAssign} return a; }`);
      lines.push(`static void *kr_spawn_${id}(void *p) { kr_spawnargs_${id} *a = (kr_spawnargs_${id} *)p; ${fnName(target.name)}(${callArgs}); return NULL; }`);
      lines.push(`static kr_task *kr_spawn_start_${id}(void *p) { kr_task *t = (kr_task *)malloc(sizeof(kr_task)); pthread_create(&t->th, NULL, kr_spawn_${id}, p); return t; }`);
    }
    return lines;
  }

  // ---- function bodies ----

  genFunction(fn: KirFunction): string[] {
    // Value/slot type tables (verifier-guaranteed consistent).
    const valueTypes = new Map<number, ResolvedType>();
    for (const p of fn.params) valueTypes.set(p.value, p.type);
    const slotTypes = new Map<string, ResolvedType>();
    const tempDecls: string[] = [];
    for (const block of fn.blocks) {
      for (const instr of block.instrs) {
        if (instr.op === "slot" && instr.slotType) {
          slotTypes.set(instr.name ?? "", instr.slotType);
        }
        if (instr.result !== undefined && instr.resultType) {
          valueTypes.set(instr.result, instr.resultType);
          tempDecls.push(`  ${cType(instr.resultType)} v${instr.result};`);
        }
      }
    }
    const slotDecls = [...slotTypes.entries()].map(([name, t]) => `  ${cType(t)} ${sanitize(name)};`);
    const lines: string[] = [`${this.signature(fn)} {`, ...tempDecls, ...slotDecls];
    const v = (id: number): string => `v${id}`;
    const typeOf = (id: number): ResolvedType => valueTypes.get(id) ?? "i64";

    for (const block of fn.blocks) {
      lines.push(`L_${sanitize(block.label)}:;`);
      for (const instr of block.instrs) {
        const res = instr.result !== undefined ? `${v(instr.result!)} = ` : "";
        const args = instr.args.map(v);
        switch (instr.op) {
          case "const": {
            let code: string;
            if (instr.constType === "string") {
              const { literal, len } = cBytesLiteral(JSON.parse(instr.constValue ?? '""') as string);
              code = `(kr_string){${literal}, ${len}, 0}`;
            } else if (instr.constType === "bool") {
              code = instr.constValue === "true" ? "true" : "false";
            } else if (instr.constType === "f64") {
              code = instr.constValue ?? "0";
            } else if (instr.constValue === "-9223372036854775808") {
              code = "(-9223372036854775807LL-1LL)";
            } else {
              code = `${instr.constValue ?? "0"}LL`;
            }
            lines.push(`  ${res}${code};`);
            break;
          }
          case "binop": {
            const sym = instr.symbol ?? "+";
            lines.push(`  ${res}(${args[0]} ${sym} ${args[1]});`);
            break;
          }
          case "unop": {
            lines.push(instr.symbol === "!" ? `  ${res}(!${args[0]});` : `  ${res}(-${args[0]});`);
            break;
          }
          case "cast": {
            const cast = instr.resultType === "f64" ? "double" : "long long";
            lines.push(`  ${res}(${cast})(${args[0]});`);
            break;
          }
          case "call": {
            lines.push(`  ${res}${fnName(instr.name ?? "")}(${args.join(", ")});`);
            break;
          }
          case "slot":
            break; // predeclared above
          case "load":
            lines.push(`  ${res}${sanitize(instr.name ?? "")};`);
            break;
          case "store":
            lines.push(`  ${sanitize(instr.name ?? "")} = ${args[0]};`);
            break;
          case "addr": {
            if (instr.symbol === "slot") {
              lines.push(`  ${res}&${sanitize(instr.name ?? "")};`);
            } else if (instr.symbol === "field") {
              const baseInfo = this.structs.get(underlyingType(typeOf(instr.args[0])).slice(7));
              const field = baseInfo?.fields[instr.fieldIndex ?? -1];
              lines.push(`  ${res}&(${args[0]}->${field?.name ?? "f0"});`);
            } else {
              // index: bounds-checked like the AST backend. The
              // result type points at the element; the length comes
              // from the base operand's array type.
              const baseInner = refInfo(typeOf(instr.args[0]))?.inner ?? "";
              const len = baseInner.startsWith("arr:") ? arrayLenOf(baseInner) : 0;
              lines.push(`  kr_bounds_idx(${args[1]}, ${len}ULL);`);
              lines.push(`  ${res}&(${args[0]}->v[${args[1]}]);`);
            }
            break;
          }
          case "loadptr":
            lines.push(`  ${res}*${args[0]};`);
            break;
          case "storeptr":
            lines.push(`  *${args[0]} = ${args[1]};`);
            break;
          case "structlit":
            lines.push(`  ${res}(kr_struct_${instr.name}){${args.join(", ")}};`);
            break;
          case "arraylit":
            lines.push(`  ${res}(${arrTypeName(instr.resultType ?? "")}){{${args.join(", ")}}};`);
            break;
          case "enumtag":
            lines.push(`  ${res}${instr.constValue ?? "0"};`);
            break;
          case "print": {
            const t = typeOf(instr.args[0]);
            const a = args[0];
            if (t === "string") {
              lines.push(`  fwrite(${a}.ptr, 1, ${a}.len, stdout);`);
              lines.push("  putchar('\\n');");
            } else if (t === "f64") lines.push(`  printf("%g\\n", ${a});`);
            else if (t === "bool") lines.push(`  printf("%s\\n", (${a}) ? "true" : "false");`);
            else if (t.startsWith("enum:")) lines.push(`  printf("%s\\n", kr_enum_name_${t.slice(5)}(${a}));`);
            else lines.push(`  printf("%lld\\n", (long long)(${a}));`);
            break;
          }
          case "spawn": {
            const id = this.spawnSites.get(instr)!;
            if (instr.args.length === 0) lines.push(`  ${res}kr_spawn_start_${id}();`);
            else lines.push(`  ${res}kr_spawn_start_${id}(kr_pack_${id}(${args.join(", ")}));`);
            break;
          }
          case "drop": {
            const t = instr.resultType ?? typeOf(instr.args[0]);
            lines.push(...this.dropLines(t, args[0]));
            break;
          }
          case "builtin": {
            lines.push(...this.genBuiltin(instr, res, args, typeOf));
            break;
          }
          case "br":
            lines.push(`  goto L_${sanitize(instr.targets?.[0] ?? "")};`);
            break;
          case "condbr":
            lines.push(`  if (${args[0]}) goto L_${sanitize(instr.targets?.[0] ?? "")};`);
            lines.push(`  goto L_${sanitize(instr.targets?.[1] ?? "")};`);
            break;
          case "ret":
            lines.push(instr.args.length ? `  return ${args[0]};` : "  return;");
            break;
        }
      }
    }
    lines.push("}");
    return lines;
  }

  private genBuiltin(instr: KirInstr, res: string, args: string[], typeOf: (id: number) => ResolvedType): string[] {
    const name = instr.name ?? "";
    const stmt = (code: string): string[] => [`  ${res}${code};`];
    switch (name) {
      case "len": return stmt(`(long long)(${args[0]}.len)`);
      case "chars": return stmt(`kr_str_chars(${args[0]})`);
      case "slice": {
        const end = args.length > 2 ? args[2] : `kr_str_chars(${args[0]})`;
        return stmt(`kr_str_slice(${args[0]}, ${args[1]}, ${end})`);
      }
      case "sha256": return stmt(`kr_sha256_hex(${args[0]})`);
      case "str_concat": return stmt(`kr_str_concat(${args[0]}, ${args[1]})`);
      case "str_eq": return stmt(`kr_str_eq(${args[0]}, ${args[1]})`);
      case "str_at": return stmt(`kr_str_at(${args[0]}, ${args[1]})`);
      case "abs": return stmt(typeOf(instr.args[0]) === "f64" ? `fabs(${args[0]})` : `kr_abs_i64(${args[0]})`);
      case "min": case "max": {
        const f = typeOf(instr.args[0]) === "f64" ? `${name}_f64` : `${name}_i64`;
        return stmt(`kr_${f}(${args[0]}, ${args[1]})`);
      }
      case "chan_create": return stmt(`kr_chan_new_${instr.constValue}()`);
      case "send": {
        const elem = underlyingType(typeOf(instr.args[0])).slice(5);
        return [`  kr_chan_send_${elem}(${args[0]}, ${args[1]});`];
      }
      case "recv": {
        const elem = underlyingType(typeOf(instr.args[0])).slice(5);
        return stmt(`kr_chan_recv_${elem}(${args[0]})`);
      }
      case "join": return [`  kr_task_join(${args[0]});`];
      case "dup": return stmt(`${args[0]}`);
      case "drop": {
        const t = instr.resultType ?? typeOf(instr.args[0]);
        return this.dropLines(t, args[0]);
      }
      case "enum_name": {
        const e = underlyingType(typeOf(instr.args[0])).slice(5);
        return stmt(`(kr_string){kr_enum_name_${e}(${args[0]}), strlen(kr_enum_name_${e}(${args[0]})), 0}`);
      }
      case "isSome": case "isOk": return stmt(`(${args[0]}.tag == 1)`);
      case "isNone": case "isErr": return stmt(`(${args[0]}.tag == 0)`);
      case "unwrapOr": {
        const info = this.structs.get(underlyingType(typeOf(instr.args[0])).slice(7));
        const payload = info?.fields.some((f) => f.name === "value") ? "value" : "ok";
        return stmt(`(${args[0]}.tag == 1 ? ${args[0]}.${payload} : ${args[1]})`);
      }
      case "checkrange": {
        const [lo, hi] = (instr.constValue ?? "0,0").split(",");
        return stmt(`kr_check_i64_range(${args[0]}, ${lo}LL, ${hi}LL)`);
      }
      default:
        throw new Error(`internal error: unhandled KIR builtin '${name}' in C emitter`);
    }
  }

  genMain(): string[] {
    return ["int main(void) {", `  ${fnName("__kir_main")}();`, "  return 0;", "}"];
  }
}

/**
 * Emit C11 for a verified KIR module. `profile` mirrors the AST
 * backend: "standard" declares sha256 from runtime/krypton_runtime.c;
 * "minimal" links no runtime objects (sha256 is rejected earlier by
 * the checker under the minimal profile).
 */
export function emitCFromKir(mod: KirModule, profile: "minimal" | "standard" = "standard"): string {
  const gen = new KirCModule(mod);
  const header = [
    ...(profile === "standard"
      ? [
          "/* Krypton (Stage 5) generated C11 from verified KIR. sha256 is declared here and implemented",
          "   in runtime/krypton_runtime.c (linked by the build command in the standard profile). String",
          "   and min/max/abs helpers are emitted inline. */",
        ]
      : [
          "/* Krypton (Stage 5) generated C11 from verified KIR (minimal runtime profile: no runtime objects",
          "   are linked; string and min/max/abs helpers are emitted inline). */",
        ]),
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    "#include <stdbool.h>",
    "#include <math.h>",
    ...(gen.chanElems.size > 0 || gen.usesTask || gen.usesJoin ? ["#include <pthread.h>"] : []),
    "typedef struct { const char *ptr; size_t len; int owned; } kr_string;",
    ...(profile === "standard" ? ["kr_string kr_sha256_hex(kr_string input);"] : []),
    "static inline long long kr_abs_i64(long long x) { return x < 0 ? -x : x; }",
    "static inline long long kr_min_i64(long long a, long long b) { return a < b ? a : b; }",
    "static inline long long kr_max_i64(long long a, long long b) { return a > b ? a : b; }",
    "static inline double kr_min_f64(double a, double b) { return a < b ? a : b; }",
    "static inline double kr_max_f64(double a, double b) { return a > b ? a : b; }",
    "static inline long long kr_bounds_idx(long long idx, unsigned long long len) {",
    "  if (idx < 0 || (unsigned long long)idx >= len) {",
    '    fprintf(stderr, "Krypton runtime error: array index out of bounds\\n");',
    "    abort();",
    "  }",
    "  return idx;",
    "}",
    "",
    ...stringRuntimeLines(),
    ...gen.concurrencyTypeDefs(),
    ...gen.typeDefs(),
    ...(gen.structs.size || gen.enums.size || gen.arrayTypes.size || gen.chanElems.size ? [""] : []),
    ...gen.prototypes(),
    ...(mod.functions.length ? [""] : []),
    ...gen.trampolines(),
  ];
  const definitions = mod.functions.flatMap((fn) => gen.genFunction(fn));
  return [...header, ...(gen.trampolines().length ? [""] : []), ...definitions, "", ...gen.genMain(), ""].join("\n");
}
