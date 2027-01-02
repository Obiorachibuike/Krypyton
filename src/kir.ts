/**
 * KIR — the Krypton Intermediate Representation (v0.5.1 foundation).
 *
 * A typed, backend-independent representation of a checked Krypton
 * program. Pipeline: source → lexer/parser → semantic checker →
 * KIR → verifier → backends. The verifier is independent of the
 * checker: it validates IR-internal invariants (instruction types,
 * SSA definition/use validity with dominance, CFG shape, signature
 * and return agreement, slot well-formedness, and block-local
 * ownership-transition sanity). Invalid IR is rejected with solver
 * diagnostics (KRY0002 at the gate) and never reaches codegen.
 *
 * Value model: expression temporaries are SSA values (%vN, defined
 * once); variables live in explicit slots (`load`/`store`), and
 * composite places are addressed with `addr` + `loadptr`/`storeptr`.
 * There are no phi nodes in v1 — slot-based memory keeps the form
 * simple and preserves the checker's mutation semantics exactly;
 * mem2reg-style promotion is a future optimizer pass.
 *
 * Ownership annotations: loads/stores carry `access` ("read" |
 * "move" | "write") recorded during lowering from the checker's
 * transfer contexts. The v1 verifier checks these block-locally
 * (a slot moved earlier in a block may not be read again in the
 * same block before being rewritten).
 *
 * Deterministic destruction (Stage 3): the `drop` instruction
 * destroys the heap resources owned by its operand value, exactly
 * once. Lowering inserts drops at every end of ownership: scope
 * exit (reverse declaration order), before `ret` for every live
 * local of the frame, on overwrite of a slot/field/element, for
 * statement temporaries at statement end, and for the explicit
 * `drop(x)` built-in. The verifier rejects drops of Copy/reference
 * types, uses of a dropped value, and reads of a slot whose loaded
 * value was dropped earlier in the block.
 *
 * Runtime drop flags (Stage 6a): a value consumed on only some
 * control paths (moved inside a taken branch, say) is still owned
 * on the other paths, so compile-time liveness alone cannot decide
 * destruction. Every droppable slot therefore carries a boolean
 * flag slot (`<slot>$flag`): set when the slot gains a value,
 * cleared when the value is moved out or destroyed. Scope-exit,
 * overwrite, and pre-`ret` drops are guarded by the flag, making
 * destruction exact on every path (and the sequence idempotent).
 */
import { Expr, Program, ResolvedType, Statement } from "./ast";
import { KryptonError } from "./token";
import {
  BUILTIN_NAMES,
  arrayElemType,
  arrayLenOf,
  checkProgram,
  isArrayType,
  refinedBounds,
  refInfo,
  underlyingType,
} from "./semantic";

export type KirOp =
  | "const" | "binop" | "unop" | "cast" | "call" | "builtin"
  | "slot" | "load" | "store"
  | "addr" | "loadptr" | "storeptr"
  | "structlit" | "arraylit" | "enumtag"
  | "print" | "spawn" | "drop"
  | "br" | "condbr" | "ret";

export type KirAccess = "read" | "move" | "write";

export interface KirInstr {
  op: KirOp;
  /** Defined SSA value id, for value-producing instructions. */
  result?: number;
  resultType?: ResolvedType;
  /** Operand value ids. */
  args: number[];
  /** Slot name / callee / builtin name / struct or enum type name. */
  name?: string;
  /** Operator text for binop/unop; sub-kind for addr ("slot"|"field"|"index"). */
  symbol?: string;
  /** Rendered literal for const/enumtag/chan_create (see verifier rules). */
  constValue?: string;
  constType?: ResolvedType;
  /** Declared type for `slot` instructions. */
  slotType?: ResolvedType;
  /** Field index for addr.field. */
  fieldIndex?: number;
  /** Branch target block labels (br: [target]; condbr: [whenTrue, whenFalse]). */
  targets?: string[];
  /** Ownership annotation for load/store/loadptr/storeptr/addr. */
  access?: KirAccess;
  /** Root slot name for place operations through a slot-rooted chain. */
  rootSlot?: string;
  loc: { line: number; column: number };
}

export interface KirBlock {
  label: string;
  instrs: KirInstr[];
}

export interface KirParam {
  name: string;
  type: ResolvedType;
  /** SSA value id carrying the incoming argument, defined at entry. */
  value: number;
}

export interface KirFunction {
  name: string;
  params: KirParam[];
  returnType: ResolvedType;
  blocks: KirBlock[]; // blocks[0] is the entry block ("entry")
}

export interface KirModule {
  structs: { name: string; fields: { name: string; type: ResolvedType }[] }[];
  enums: { name: string; variants: string[] }[];
  functions: KirFunction[];
}

export interface KirVerifyResult {
  ok: boolean;
  errors: string[];
}

// ---------------------------------------------------------------------------
// Verifier
// ---------------------------------------------------------------------------

const NUMERIC = new Set(["i64", "f64"]);
const TERMINATORS = new Set(["br", "condbr", "ret"]);

interface BuiltinSig {
  check(args: ResolvedType[], instr: KirInstr, ctx: VerifyCtx): ResolvedType | undefined;
}
interface VerifyCtx {
  structs: Map<string, { name: string; fields: { name: string; type: ResolvedType }[] }>;
  enums: Map<string, { name: string; variants: string[] }>;
  sigs: Map<string, KirFunction>;
}

const BUILTIN_SIGS: Record<string, BuiltinSig> = {
  len: { check: (a) => (a.length === 1 && a[0] === "string" ? "i64" : undefined) },
  chars: { check: (a) => (a.length === 1 && a[0] === "string" ? "i64" : undefined) },
  slice: { check: (a) => ((a.length === 2 || a.length === 3) && a[0] === "string" && a.slice(1).every((t) => t === "i64") ? "string" : undefined) },
  sha256: { check: (a) => (a.length === 1 && a[0] === "string" ? "string" : undefined) },
  str_concat: { check: (a) => (a.length === 2 && a[0] === "string" && a[1] === "string" ? "string" : undefined) },
  str_eq: { check: (a) => (a.length === 2 && a[0] === "string" && a[1] === "string" ? "bool" : undefined) },
  str_at: { check: (a) => (a.length === 2 && a[0] === "string" && a[1] === "i64" ? "string" : undefined) },
  abs: { check: (a) => (a.length === 1 && NUMERIC.has(a[0]) ? a[0] : undefined) },
  min: { check: (a) => (a.length === 2 && NUMERIC.has(a[0]) && a[0] === a[1] ? a[0] : undefined) },
  max: { check: (a) => (a.length === 2 && NUMERIC.has(a[0]) && a[0] === a[1] ? a[0] : undefined) },
  send: { check: (a) => (a.length === 2 && a[0].startsWith("chan:") && a[1] === a[0].slice(5) ? "void" : undefined) },
  recv: { check: (a) => (a.length === 1 && a[0].startsWith("chan:") ? a[0].slice(5) : undefined) },
  join: { check: (a) => (a.length === 1 && a[0] === "task" ? "void" : undefined) },
  dup: { check: (a) => (a.length === 1 && a[0].startsWith("chan:") ? a[0] : undefined) },
  chan_create: { check: (a, instr) => (a.length === 0 && instr.constValue ? `chan:${instr.constValue}` : undefined) },
  // Lowering emits the dedicated `drop` opcode; the builtin form is
  // accepted here for hand-written IR with the same validity rule.
  drop: { check: (a, _instr, ctx) => (a.length === 1 && !kirIsCopy(a[0], ctx.structs) && !refInfo(a[0]) ? "void" : undefined) },
  enum_name: { check: (a) => (a.length === 1 && a[0].startsWith("enum:") ? "string" : undefined) },
  // Stage 4 Option/Result predicates: any synthesized container
  // struct (tag field first). some/none/ok/err never reach KIR as
  // builtins — the checker rewrites them to synthesized ctor calls.
  isSome: { check: (a, _i, ctx) => (a.length === 1 && a[0].startsWith("struct:") && ctx.structs.get(a[0].slice(7))?.fields[0]?.name === "tag" ? "bool" : undefined) },
  isNone: { check: (a, _i, ctx) => (a.length === 1 && a[0].startsWith("struct:") && ctx.structs.get(a[0].slice(7))?.fields[0]?.name === "tag" ? "bool" : undefined) },
  isOk: { check: (a, _i, ctx) => (a.length === 1 && a[0].startsWith("struct:") && ctx.structs.get(a[0].slice(7))?.fields[0]?.name === "tag" ? "bool" : undefined) },
  isErr: { check: (a, _i, ctx) => (a.length === 1 && a[0].startsWith("struct:") && ctx.structs.get(a[0].slice(7))?.fields[0]?.name === "tag" ? "bool" : undefined) },
  unwrapOr: {
    check: (a, _i, ctx) => {
      if (a.length !== 2 || !a[0].startsWith("struct:")) return undefined;
      const info = ctx.structs.get(a[0].slice(7));
      const pf = info?.fields.find((f) => f.name === "value") ?? info?.fields.find((f) => f.name === "ok");
      return pf && a[1] === pf.type ? pf.type : undefined;
    },
  },
  // Stage 5 refinement-lite: runtime range check emitted by lowering
  // at conversions into a refined type. constValue is "lo,hi".
  checkrange: {
    check: (a, instr) => {
      if (a.length !== 1 || a[0] !== "i64") return undefined;
      const m = /^(-?\d+),(-?\d+)$/.exec(instr.constValue ?? "");
      if (!m || Number(m[1]) > Number(m[2])) return undefined;
      return "i64";
    },
  },
};

/** Structural type-reference sanity for module-level declarations. */
function typeWellFormed(t: ResolvedType, errors: string[], where: string): void {
  const r = refInfo(t);
  const base = r ? r.inner : t;
  const ok =
    ["i64", "f64", "bool", "string", "void"].includes(base) ||
    base.startsWith("struct:") || base.startsWith("enum:") ||
    base.startsWith("chan:") || base === "task" ||
    (base.startsWith("arr:") && /^\d+$/.test(base.slice(base.lastIndexOf(":") + 1)));
  if (!ok) errors.push(`${where}: malformed type '${t}'`);
}

/**
 * Independently verify a KIR module. Returns all diagnostics found
 * (capped); never throws on malformed IR — malformed IR is data.
 */
export function verifyKir(mod: KirModule): KirVerifyResult {
  const errors: string[] = [];
  const fail = (msg: string): void => {
    if (errors.length < 50) errors.push(msg);
  };
  const ctx: VerifyCtx = {
    structs: new Map(mod.structs.map((s) => [s.name, s])),
    enums: new Map(mod.enums.map((e) => [e.name, e])),
    sigs: new Map(),
  };
  for (const s of mod.structs) for (const f of s.fields) typeWellFormed(f.type, errors, `struct ${s.name}`);
  for (const fn of mod.functions) {
    if (ctx.sigs.has(fn.name)) fail(`duplicate function '${fn.name}'`);
    ctx.sigs.set(fn.name, fn);
    for (const p of fn.params) typeWellFormed(p.type, errors, `fn ${fn.name}`);
    typeWellFormed(fn.returnType, errors, `fn ${fn.name}`);
  }
  for (const fn of mod.functions) verifyFunction(fn, ctx, fail);
  return { ok: errors.length === 0, errors };
}

function verifyFunction(fn: KirFunction, ctx: VerifyCtx, fail: (m: string) => void): void {
  const at = (label: string, i: number) => `${fn.name}:${label}#${i}`;
  if (fn.blocks.length === 0) { fail(`${fn.name}: function has no blocks`); return; }
  const blockIndex = new Map<string, number>();
  fn.blocks.forEach((b, i) => {
    if (blockIndex.has(b.label)) fail(`${fn.name}: duplicate block label '${b.label}'`);
    blockIndex.set(b.label, i);
  });
  // Successor edges.
  const succ: number[][] = fn.blocks.map((b) => {
    const last = b.instrs[b.instrs.length - 1];
    if (!last || !TERMINATORS.has(last.op)) return [];
    return (last.targets ?? []).map((t) => {
      const idx = blockIndex.get(t);
      if (idx === undefined) fail(`${at(b.label, b.instrs.length - 1)}: branch to unknown block '${t}'`);
      return idx ?? -1;
    }).filter((i) => i >= 0);
  });
  // Reachability + dominators (iterative, entry = block 0).
  const reachable = new Set<number>([0]);
  const work = [0];
  while (work.length) {
    const cur = work.pop()!;
    for (const s of succ[cur]) if (!reachable.has(s)) { reachable.add(s); work.push(s); }
  }
  const preds: number[][] = fn.blocks.map(() => []);
  succ.forEach((ss, i) => ss.forEach((s) => preds[s].push(i)));
  const dom = new Map<number, Set<number>>();
  for (const i of reachable) dom.set(i, new Set(reachable));
  dom.get(0)!.clear(); dom.get(0)!.add(0);
  let changed = true;
  while (changed) {
    changed = false;
    for (const i of reachable) {
      if (i === 0) continue;
      const ps = preds[i].filter((p) => reachable.has(p));
      if (ps.length === 0) continue;
      let next = new Set(dom.get(ps[0])!);
      for (let k = 1; k < ps.length; k++) {
        const d = dom.get(ps[k])!;
        next = new Set([...next].filter((x) => d.has(x)));
      }
      next.add(i);
      const prev = dom.get(i)!;
      if (next.size !== prev.size || [...next].some((x) => !prev.has(x))) { dom.set(i, next); changed = true; }
    }
  }
  const dominates = (a: number, b: number): boolean => !!dom.get(b)?.has(a);

  // Value + slot definitions.
  interface Def { block: number; index: number; type: ResolvedType }
  const defs = new Map<number, Def>();
  for (const p of fn.params) {
    if (defs.has(p.value)) fail(`${fn.name}: parameter value %v${p.value} defined twice`);
    defs.set(p.value, { block: 0, index: -1, type: p.type });
  }
  const slotDefs = new Map<string, { block: number; index: number; type: ResolvedType }>();
  fn.blocks.forEach((b, bi) => {
    if (b.instrs.length === 0) fail(`${fn.name}:${b.label}: empty block`);
    b.instrs.forEach((instr, ii) => {
      if (instr.op === "slot") {
        if (slotDefs.has(instr.name ?? "")) fail(`${at(b.label, ii)}: slot '${instr.name}' declared twice`);
        slotDefs.set(instr.name ?? "", { block: bi, index: ii, type: instr.slotType ?? "void" });
      }
      if (instr.result !== undefined) {
        if (defs.has(instr.result)) fail(`${at(b.label, ii)}: value %v${instr.result} defined twice`);
        defs.set(instr.result, { block: bi, index: ii, type: instr.resultType ?? "void" });
      }
    });
  });

  // Value id -> root slot its definition loaded from (for drop checks).
  const defRoot = new Map<number, string>();
  fn.blocks.forEach((b) => {
    for (const instr of b.instrs) {
      if (instr.result === undefined) continue;
      const root = instr.op === "load" ? instr.name : instr.rootSlot;
      if (root !== undefined) defRoot.set(instr.result, root);
    }
  });

  const slotTypeOf = (name: string | undefined, where: string): ResolvedType | undefined => {
    const d = name !== undefined ? slotDefs.get(name) : undefined;
    if (!d) { fail(`${where}: use of undeclared slot '${name}'`); return undefined; }
    return d.type;
  };
  const useDominates = (defBlock: number, defIndex: number, useBlock: number, useIndex: number): boolean => {
    if (!reachable.has(useBlock)) return true; // dead block: existence check only (documented leniency)
    if (defBlock === useBlock) return defIndex < useIndex;
    return dominates(defBlock, useBlock);
  };

  fn.blocks.forEach((b, bi) => {
    // Terminator discipline.
    b.instrs.forEach((instr, ii) => {
      if (TERMINATORS.has(instr.op) && ii !== b.instrs.length - 1) {
        fail(`${at(b.label, ii)}: terminator '${instr.op}' is not the last instruction of its block`);
      }
    });
    const last = b.instrs[b.instrs.length - 1];
    if (!last || !TERMINATORS.has(last.op)) fail(`${fn.name}:${b.label}: block does not end with a terminator (br/condbr/ret)`);

    // Block-local ownership tracking (reset per block; see module doc).
    const moved = new Set<string>();
    const droppedValues = new Set<number>();
    const ownCheck = (instr: KirInstr, ii: number): void => {
      const slot =
        instr.op === "load" || instr.op === "store" || (instr.op === "addr" && instr.symbol === "slot")
          ? instr.name
          : instr.rootSlot;
      if (instr.op === "store") moved.delete(instr.name ?? "");
      if (instr.op === "storeptr" && instr.rootSlot) moved.delete(instr.rootSlot);
      if (!slot) return;
      if (instr.access === "move") {
        if (moved.has(slot)) fail(`${at(b.label, ii)}: slot '${slot}' moved again without an intervening store (use-after-move)`);
        moved.add(slot);
      } else if (instr.access === "read" || instr.access === undefined) {
        if (moved.has(slot)) fail(`${at(b.label, ii)}: use of moved slot '${slot}'`);
      }
    };

    b.instrs.forEach((instr, ii) => {
      const where = at(b.label, ii);
      // Operand existence + dominance.
      const argTypes: ResolvedType[] = [];
      for (const a of instr.args) {
        const d = defs.get(a);
        if (!d) { fail(`${where}: use of undefined value %v${a}`); argTypes.push("void"); continue; }
        if (!useDominates(d.block, d.index, bi, ii)) fail(`${where}: use of %v${a} is not dominated by its definition`);
        if (droppedValues.has(a)) fail(`${where}: use of dropped value %v${a}`);
        argTypes.push(d.type);
      }
      const needResult = (t: ResolvedType): void => {
        if (instr.result === undefined) fail(`${where}: '${instr.op}' must define a result`);
        else if (instr.resultType !== t) fail(`${where}: '${instr.op}' result type ${instr.resultType} does not match expected ${t}`);
      };
      const noResult = (): void => { if (instr.result !== undefined) fail(`${where}: '${instr.op}' must not define a result`); };
      switch (instr.op) {
        case "const": {
          const ct = instr.constType ?? "";
          needResult(ct);
          if (!["i64", "f64", "bool", "string"].includes(ct)) fail(`${where}: const type must be i64/f64/bool/string, got '${ct}'`);
          const v = instr.constValue ?? "";
          if (ct === "i64" && !/^-?\d+$/.test(v)) fail(`${where}: malformed i64 constant '${v}'`);
          if (ct === "f64" && !Number.isFinite(Number(v))) fail(`${where}: malformed f64 constant '${v}'`);
          if (ct === "bool" && v !== "true" && v !== "false") fail(`${where}: malformed bool constant '${v}'`);
          if (ct === "string") { try { JSON.parse(v); } catch { fail(`${where}: malformed string constant`); } }
          break;
        }
        case "binop": {
          const [lt, rt] = argTypes;
          const op = instr.symbol ?? "";
          let expected: ResolvedType | undefined;
          if (["+", "-", "*", "/", "%"].includes(op)) {
            if (NUMERIC.has(lt) && lt === rt && (op !== "%" || lt === "i64")) expected = lt;
          } else if (["<", "<=", ">", ">="].includes(op)) {
            if (NUMERIC.has(lt) && lt === rt) expected = "bool";
          } else if (op === "==" || op === "!=") {
            if (lt === rt && (NUMERIC.has(lt) || lt === "bool" || lt.startsWith("enum:"))) expected = "bool";
          }
          if (!expected) fail(`${where}: binop '${op}' has invalid operand types ${lt}, ${rt}`);
          else needResult(expected);
          break;
        }
        case "unop": {
          const op = instr.symbol ?? "";
          if (op === "-" && NUMERIC.has(argTypes[0])) needResult(argTypes[0]);
          else if (op === "!" && argTypes[0] === "bool") needResult("bool");
          else fail(`${where}: unop '${op}' has invalid operand type ${argTypes[0]}`);
          break;
        }
        case "cast": {
          const pairs: Record<string, string> = { i64: "f64", f64: "i64" };
          if (pairs[argTypes[0]] === instr.resultType) needResult(instr.resultType!);
          else fail(`${where}: cast from ${argTypes[0]} to ${instr.resultType} is not supported`);
          break;
        }
        case "call": {
          const sig = ctx.sigs.get(instr.name ?? "");
          if (!sig) { fail(`${where}: call to unknown function '${instr.name}'`); break; }
          if (instr.args.length !== sig.params.length) fail(`${where}: call to '${instr.name}' has ${instr.args.length} argument(s), expected ${sig.params.length}`);
          sig.params.forEach((p, i) => {
            if (argTypes[i] !== p.type) fail(`${where}: argument ${i} of '${instr.name}' has type ${argTypes[i]}, expected ${p.type}`);
          });
          if (sig.returnType === "void") noResult(); else needResult(sig.returnType);
          break;
        }
        case "builtin": {
          const sig = BUILTIN_SIGS[instr.name ?? ""];
          if (!sig) { fail(`${where}: unknown builtin '${instr.name}'`); break; }
          const rt = sig.check(argTypes, instr, ctx);
          if (rt === undefined) fail(`${where}: builtin '${instr.name}' has invalid operand types (${argTypes.join(", ")})`);
          else if (rt === "void") noResult();
          else needResult(rt);
          break;
        }
        case "slot": {
          noResult();
          const key = instr.name ?? "";
          const d = slotDefs.get(key);
          if (d && (d.block !== bi || d.index !== ii)) fail(`${where}: slot '${key}' redeclared`);
          if (!instr.slotType) fail(`${where}: slot '${key}' has no declared type`);
          break;
        }
        case "load": {
          const st = slotTypeOf(instr.name, where);
          const d = instr.name !== undefined ? slotDefs.get(instr.name) : undefined;
          if (d && !useDominates(d.block, d.index, bi, ii)) fail(`${where}: load of slot '${instr.name}' is not dominated by its declaration`);
          if (st) needResult(st);
          break;
        }
        case "store": {
          const st = slotTypeOf(instr.name, where);
          const d = instr.name !== undefined ? slotDefs.get(instr.name) : undefined;
          if (d && !useDominates(d.block, d.index, bi, ii)) fail(`${where}: store to slot '${instr.name}' is not dominated by its declaration`);
          if (instr.args.length !== 1) fail(`${where}: store takes exactly one value`);
          else if (st && argTypes[0] !== st) fail(`${where}: store value type ${argTypes[0]} does not match slot type ${st}`);
          noResult();
          break;
        }
        case "addr": {
          const kind = instr.symbol ?? "";
          if (kind === "slot") {
            const st = slotTypeOf(instr.name, where);
            if (st) {
              if (instr.resultType !== `&${st}` && instr.resultType !== `&mut ${st}`) {
                fail(`${where}: addr.slot result type ${instr.resultType} does not match slot type ${st}`);
              } else if (instr.result === undefined) {
                fail(`${where}: 'addr' must define a result`);
              }
            }
          } else if (kind === "field") {
            const bt = argTypes[0];
            const r = refInfo(bt);
            const info = r && r.inner.startsWith("struct:") ? ctx.structs.get(r.inner.slice(7)) : undefined;
            const field = info?.fields[instr.fieldIndex ?? -1];
            if (!info || !field) fail(`${where}: addr.field on non-struct type ${bt}`);
            else needResult(`${r!.mutable ? "&mut " : "&"}${field.type}`);
          } else if (kind === "index") {
            const bt = argTypes[0];
            const r = refInfo(bt);
            const under = r ? r.inner : bt;
            if (!under.startsWith("arr:") || argTypes[1] !== "i64") fail(`${where}: addr.index requires an array pointer and i64 index, got ${bt}, ${argTypes[1]}`);
            else needResult(`${r!.mutable ? "&mut " : "&"}${arrayElemType(under)}`);
          } else {
            fail(`${where}: unknown addr kind '${kind}'`);
          }
          break;
        }
        case "loadptr": {
          const r = refInfo(argTypes[0]);
          if (!r) fail(`${where}: loadptr requires a reference operand, got ${argTypes[0]}`);
          else needResult(r.inner);
          break;
        }
        case "storeptr": {
          const r = refInfo(argTypes[0]);
          if (!r) fail(`${where}: storeptr requires a reference operand, got ${argTypes[0]}`);
          else if (argTypes[1] !== r.inner) fail(`${where}: storeptr value type ${argTypes[1]} does not match pointee type ${r.inner}`);
          noResult();
          break;
        }
        case "structlit": {
          const info = ctx.structs.get(instr.name ?? "");
          if (!info) { fail(`${where}: structlit of unknown struct '${instr.name}'`); break; }
          if (instr.args.length !== info.fields.length) fail(`${where}: structlit of '${instr.name}' has ${instr.args.length} field(s), expected ${info.fields.length}`);
          info.fields.forEach((f, i) => {
            if (argTypes[i] !== f.type) fail(`${where}: structlit field '${f.name}' has type ${argTypes[i]}, expected ${f.type}`);
          });
          needResult(`struct:${info.name}`);
          break;
        }
        case "arraylit": {
          const rt = instr.resultType ?? "";
          if (!rt.startsWith("arr:")) fail(`${where}: arraylit result type must be an array type`);
          else {
            const elem = arrayElemType(rt);
            if (instr.args.length !== arrayLenOf(rt)) fail(`${where}: arraylit has ${instr.args.length} element(s), expected ${arrayLenOf(rt)}`);
            argTypes.forEach((t, i) => { if (t !== elem) fail(`${where}: arraylit element ${i} has type ${t}, expected ${elem}`); });
          }
          break;
        }
        case "enumtag": {
          const info = ctx.enums.get(instr.name ?? "");
          if (!info) { fail(`${where}: enumtag of unknown enum '${instr.name}'`); break; }
          const tag = Number(instr.constValue ?? "-1");
          if (!Number.isInteger(tag) || tag < 0 || tag >= info.variants.length) fail(`${where}: enumtag index ${instr.constValue} out of range for enum '${instr.name}'`);
          needResult(`enum:${info.name}`);
          break;
        }
        case "print": {
          if (instr.args.length !== 1) fail(`${where}: print takes exactly one value`);
          else {
            const t = argTypes[0];
            if (!(NUMERIC.has(t) || t === "bool" || t === "string" || t.startsWith("enum:"))) {
              fail(`${where}: print operand of type ${t} is not printable`);
            }
          }
          noResult();
          break;
        }
        case "spawn": {
          const sig = ctx.sigs.get(instr.name ?? "");
          if (!sig) { fail(`${where}: spawn of unknown function '${instr.name}'`); break; }
          if (sig.returnType !== "void") fail(`${where}: spawn target '${instr.name}' must return void`);
          sig.params.forEach((p, i) => {
            if (argTypes[i] !== p.type) fail(`${where}: spawn argument ${i} has type ${argTypes[i]}, expected ${p.type}`);
          });
          needResult("task");
          break;
        }
        case "br": {
          if ((instr.targets ?? []).length !== 1) fail(`${where}: br requires exactly one target`);
          noResult();
          break;
        }
        case "condbr": {
          if ((instr.targets ?? []).length !== 2) fail(`${where}: condbr requires exactly two targets`);
          if (argTypes[0] !== "bool") fail(`${where}: condbr condition must be bool, got ${argTypes[0]}`);
          noResult();
          break;
        }
        case "drop": {
          if (instr.args.length !== 1) fail(`${where}: drop takes exactly one value`);
          else {
            const t = argTypes[0];
            if (t === "void" || refInfo(t) || kirIsCopy(t, ctx.structs)) {
              fail(`${where}: drop of non-owning type ${t} (only string/struct/array values with non-Copy parts can be dropped)`);
            }
            if (instr.resultType !== undefined && instr.resultType !== t) {
              fail(`${where}: drop type annotation ${instr.resultType} does not match operand type ${t}`);
            }
            droppedValues.add(instr.args[0]);
            const root = defRoot.get(instr.args[0]);
            if (root !== undefined) moved.add(root);
          }
          noResult();
          break;
        }
        case "ret": {
          if (fn.returnType === "void") {
            if (instr.args.length !== 0) fail(`${where}: void function '${fn.name}' returns a value`);
          } else if (instr.args.length !== 1 || argTypes[0] !== fn.returnType) {
            fail(`${where}: return type ${argTypes[0] ?? "none"} does not match declared ${fn.returnType}`);
          }
          noResult();
          break;
        }
        default:
          fail(`${where}: unknown opcode '${instr.op}'`);
      }
      ownCheck(instr, ii);
    });
  });
}

// ---------------------------------------------------------------------------
// Lowering: checked AST -> KIR
// ---------------------------------------------------------------------------

export const KIR_VERSION = 1;

/** Mirror of the checker's type resolution (written types -> resolved types). */
function resolveRawType(raw: string, structs: Set<string>, enums: Set<string>): ResolvedType {
  const r = refInfo(raw);
  const base = r ? r.inner : raw;
  const arrMatch = /^\[(.+);\s*(\d+)\]$/.exec(base);
  if (arrMatch) {
    const elem = resolveRawType(arrMatch[1], structs, enums);
    return r ? `${r.mutable ? "&mut " : "&"}arr:${elem}:${arrMatch[2]}` : `arr:${elem}:${arrMatch[2]}`;
  }
  // Stage 4 refinement-lite: KIR storage for bounded integers is
  // i64; range checks are enforced by the concrete backends (and
  // the interpreter), so refined types canonicalize here.
  if (/^i64\[-?\d+,\s*-?\d+\]$/.test(base)) {
    return r ? `${r.mutable ? "&mut " : "&"}i64` : "i64";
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
  else if (/^chan<(.+)>$/.test(base)) resolved = `chan:${/^chan<(.+)>$/.exec(base)![1]}`;
  else if (base === "task") resolved = "task";
  else resolved = base;
  return r ? `${r.mutable ? "&mut " : "&"}${resolved}` : resolved;
}

type StructInfo = { name: string; fields: { name: string; type: ResolvedType }[] };
type EnumInfo = { name: string; variants: string[] };
interface FnSig { params: { name: string; type: ResolvedType }[]; returnType: ResolvedType }

function kirIsCopy(t: ResolvedType, structs: Map<string, StructInfo>, seen = new Set<string>()): boolean {
  if (t === "i64" || t === "f64" || t === "bool") return true;
  if (t.startsWith("enum:")) return true;
  if (t.startsWith("&mut ")) return false;
  if (t.startsWith("&")) return true;
  if (t.startsWith("arr:")) return kirIsCopy(arrayElemType(t), structs, seen);
  if (t.startsWith("struct:")) {
    const name = t.slice(7);
    if (seen.has(name)) return false;
    seen.add(name);
    const info = structs.get(name);
    return info ? info.fields.every((f) => kirIsCopy(f.type, structs, seen)) : false;
  }
  return false;
}

interface Val { id: number; type: ResolvedType }
interface Place { ptr: Val; pointee: ResolvedType; rootSlot?: string }

/** A named slot or anonymous temp slot tracked for deterministic
 *  destruction. `live` means the slot currently owns its value (it
 *  has not been moved out of or destroyed yet). */
interface ScopeEntry {
  slot: string;
  type: ResolvedType;
  live: boolean;
  /** Stage 5: refined-integer bounds of this slot's declared type,
   *  when it has one (storage is i64; conversions re-check). */
  refined?: [number, number];
}

class FnLower {
  blocks: KirBlock[] = [];
  private current: KirBlock;
  private dead = false;
  private nextValue = 0;
  private nextSlot = 0;
  private nextLabel = 0;
  scopes: Map<string, ScopeEntry>[] = [new Map()];
  /** Per-scope owned slots (named bindings and temp slots) in
   *  creation order; parallel to `scopes`. Dropped in reverse. */
  ownedLists: ScopeEntry[][] = [[]];
  /** Statement temporaries: fresh droppable values not yet consumed;
   *  dropped at statement end (see Lowerer.flushTemps). */
  temps: Val[] = [];

  constructor(
    private owner: Lowerer,
    readonly name: string,
    readonly returnType: ResolvedType,
  ) {
    this.current = { label: "entry", instrs: [] };
    this.blocks.push(this.current);
  }

  get isDead(): boolean { return this.dead; }
  setDead(d: boolean): void { this.dead = d; }

  freshValue(): number { return this.nextValue++; }
  allocSlot(base: string): string { return `${base}$${this.nextSlot++}`; }
  freshLabel(): string { return `b${this.nextLabel++}`; }

  pushScope(): void { this.scopes.push(new Map()); this.ownedLists.push([]); }
  popScope(): void { this.scopes.pop(); this.ownedLists.pop(); }
  bind(name: string, entry: ScopeEntry): void {
    this.scopes[this.scopes.length - 1].set(name, entry);
    this.ownedLists[this.ownedLists.length - 1].push(entry);
  }
  /** Track an anonymous temp slot (rvalue projection) for destruction. */
  trackTempSlot(slot: string, type: ResolvedType, live: boolean): ScopeEntry {
    const entry: ScopeEntry = { slot, type, live };
    this.ownedLists[this.ownedLists.length - 1].push(entry);
    return entry;
  }
  lookup(name: string): ScopeEntry | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i].get(name);
      if (s) return s;
    }
    return undefined;
  }

  emit(instr: KirInstr): void {
    if (!this.dead) this.current.instrs.push(instr);
  }

  /** Emit a value-producing instruction; allocates and returns its id. */
  val(type: ResolvedType, partial: Omit<KirInstr, "result" | "resultType" | "loc">, loc: { line: number; column: number }): Val {
    const id = this.freshValue();
    this.emit({ ...partial, result: id, resultType: type, args: partial.args ?? [], loc });
    return { id, type };
  }

  startBlock(label: string): void {
    this.current = { label, instrs: [] };
    this.blocks.push(this.current);
    this.dead = false;
  }

  branchTo(label: string, loc: { line: number; column: number }): void {
    this.emit({ op: "br", args: [], targets: [label], loc });
    this.dead = true;
  }

  condBranch(cond: Val, whenTrue: string, whenFalse: string, loc: { line: number; column: number }): void {
    this.emit({ op: "condbr", args: [cond.id], targets: [whenTrue, whenFalse], loc });
    this.dead = true;
  }

  get L(): Lowerer { return this.owner; }
}

class Lowerer {
  structs = new Map<string, StructInfo>();
  enums = new Map<string, EnumInfo>();
  sigs = new Map<string, FnSig>();
  /** Stage 5: refined bounds by written AST type, per function
   *  (parameters + return) and per struct field. KIR types
   *  canonicalize refined integers to i64, so lowering recovers
   *  the bounds here to emit checkrange conversions. */
  private rawSigs = new Map<string, { params: ([number, number] | undefined)[]; returnBounds: [number, number] | undefined }>();
  private rawStructFields = new Map<string, ([number, number] | undefined)[]>();

  constructor(program: Program) {
    const structNames = new Set(program.structs.map((s) => s.name));
    const enumNames = new Set(program.enums.map((s) => s.name));
    for (const s of program.structs) {
      if (s.typeParams?.length) continue; // Stage 4 template: only concrete instantiations are IR types
      this.structs.set(s.name, {
        name: s.name,
        fields: s.fields.map((f) => ({ name: f.name, type: resolveRawType(f.type.name, structNames, enumNames) })),
      });
    }
    for (const e of program.enums) {
      this.enums.set(e.name, { name: e.name, variants: e.variants.map((v) => v.name) });
    }
    for (const s of program.structs) {
      if (s.typeParams?.length) continue;
      this.rawStructFields.set(s.name, s.fields.map((f) => refinedBounds(f.type.name) ?? undefined));
    }
    for (const fn of program.functions) {
      this.rawSigs.set(fn.name, {
        params: fn.params.map((p) => refinedBounds(p.type.name) ?? undefined),
        returnBounds: refinedBounds(fn.returnType.name) ?? undefined,
      });
      if (fn.typeParams?.length) continue; // Stage 4 template: clones are ordinary functions
      this.sigs.set(fn.name, {
        params: fn.params.map((p) => ({ name: p.name, type: resolveRawType(p.type.name, structNames, enumNames) })),
        returnType: resolveRawType(fn.returnType.name, structNames, enumNames),
      });
    }
    this.structNames = structNames;
    this.enumNames = enumNames;
  }
  private structNames: Set<string>;
  private enumNames: Set<string>;

  resolve(raw: string): ResolvedType {
    return resolveRawType(raw, this.structNames, this.enumNames);
  }

  isCopy(t: ResolvedType): boolean { return kirIsCopy(t, this.structs); }

  /** Owning types whose heap resources `drop` destroys: non-Copy and
   *  not a reference (borrows own nothing). */
  isDroppable(t: ResolvedType): boolean {
    return t !== "void" && !refInfo(t) && !this.isCopy(t);
  }

  /** Stage 5: wrap an i64 SSA value with a checkrange conversion
   *  when the target type is refined. Returns the (possibly new)
   *  value id to use. */
  private checkBounds(b: FnLower, id: number, bounds: [number, number] | undefined, loc: { line: number; column: number }): number {
    if (!bounds) return id;
    return b.val("i64", { op: "builtin", name: "checkrange", args: [id], constValue: `${bounds[0]},${bounds[1]}` }, loc).id;
  }

  /** Register a freshly produced droppable value as a statement
   *  temporary: unless a consumption site deregisters it (store,
   *  call argument, return, container field, drop), it is destroyed
   *  at statement end. */
  fresh(b: FnLower, v: Val): Val {
    if (this.isDroppable(v.type)) b.temps.push(v);
    return v;
  }

  /** Deregister a temporary (ownership transferred to its consumer). */
  consumeTemp(b: FnLower, id: number): void {
    if (id >= 0 && b.temps.some((t) => t.id === id)) {
      b.temps = b.temps.filter((t) => t.id !== id);
    }
  }

  /** Emit `drop` for a value known to be droppable; deregisters it. */
  emitDrop(b: FnLower, v: Val, loc: { line: number; column: number }): void {
    if (!this.isDroppable(v.type)) {
      throw new Error(`internal error: drop of non-droppable type ${v.type} in KIR lowering`);
    }
    b.emit({ op: "drop", args: [v.id], resultType: v.type, loc });
    this.consumeTemp(b, v.id);
  }

  /** Destroy pending statement temporaries (youngest first). */
  flushTemps(b: FnLower, loc: { line: number; column: number }): void {
    const pending = b.temps;
    b.temps = [];
    for (let i = pending.length - 1; i >= 0; i--) {
      b.emit({ op: "drop", args: [pending[i].id], resultType: pending[i].type, loc });
    }
  }

  /** Flag slot paired with an owned slot (Stage 6a runtime drop
   *  flags): `true` while the slot still owns its value. */
  private flagSlotOf(e: ScopeEntry): string {
    return `${e.slot}$flag`;
  }

  /** Record (clear) ownership in a slot's drop flag. */
  private storeFlag(b: FnLower, e: ScopeEntry, value: boolean, loc: { line: number; column: number }): void {
    const c = b.val("bool", { op: "const", args: [], constType: "bool", constValue: value ? "true" : "false" }, loc);
    b.emit({ op: "store", args: [c.id], name: this.flagSlotOf(e), access: "write", loc });
  }

  /** Declare the drop-flag slot for a freshly bound droppable slot
   *  and mark it owning. Call right after the slot's first store. */
  private initFlag(b: FnLower, slot: string, loc: { line: number; column: number }): void {
    b.emit({ op: "slot", args: [], name: `${slot}$flag`, slotType: "bool", loc });
    const c = b.val("bool", { op: "const", args: [], constType: "bool", constValue: "true" }, loc);
    b.emit({ op: "store", args: [c.id], name: `${slot}$flag`, access: "write", loc });
  }

  /**
   * Guarded destruction of an owned slot (Stage 6a): the value may
   * already have been consumed on this execution path (compile-time
   * `live` is an AND over paths, so it cannot tell). Test the flag
   * first; only the owning path loads and drops the value, then
   * clears the flag so repeated passes stay idempotent. The value
   * load lives in the drop block (not the flag-test block) so the
   * verifier's block-local moved-slot tracking stays sound even
   * when the move happened earlier in the same outer block.
   */
  private dropSlotEntry(b: FnLower, e: ScopeEntry, loc: { line: number; column: number }): void {
    if (b.isDead) return; // unreachable tail: a `ret` already destroyed everything
    const flag = b.val("bool", { op: "load", args: [], name: this.flagSlotOf(e), access: "read" }, loc);
    const dropL = b.freshLabel();
    const nextL = b.freshLabel();
    b.condBranch(flag, dropL, nextL, loc);
    b.startBlock(dropL);
    const old = b.val(e.type, { op: "load", args: [], name: e.slot, access: "read" }, loc);
    b.emit({ op: "drop", args: [old.id], resultType: e.type, loc });
    this.storeFlag(b, e, false, loc);
    b.branchTo(nextL, loc);
    b.startBlock(nextL);
    e.live = false;
  }

  /** Destroy the current scope's owned slots (reverse order).
   *  Drops are flag-guarded: a slot consumed on some paths still
   *  owns its value on the others and must be destroyed there. */
  emitScopeDrops(b: FnLower, loc: { line: number; column: number }): void {
    const list = b.ownedLists[b.ownedLists.length - 1];
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (this.isDroppable(e.type)) this.dropSlotEntry(b, e, loc);
    }
  }

  /** Destroy statement temporaries, then every live owned slot from
   *  the innermost scope outward (used before `ret` and at fallthrough). */
  emitAllDrops(b: FnLower, loc: { line: number; column: number }): void {
    this.flushTemps(b, loc);
    for (let s = b.ownedLists.length - 1; s >= 0; s--) {
      const list = b.ownedLists[s];
      for (let i = list.length - 1; i >= 0; i--) {
        const e = list[i];
        if (this.isDroppable(e.type)) this.dropSlotEntry(b, e, loc);
      }
    }
  }

  /** Scope exit: destroy the scope's owned slots, then pop it. */
  popScopeDrops(b: FnLower, loc: { line: number; column: number }): void {
    this.emitScopeDrops(b, loc);
    b.popScope();
  }

  /** Destroy a variable slot's current value before it is overwritten
   *  (flag-guarded: a no-op at runtime if already consumed; skipped
   *  entirely for Copy slots, which own nothing). */
  dropOldSlot(b: FnLower, name: string, loc: { line: number; column: number }): void {
    const e = b.lookup(name);
    if (e && this.isDroppable(e.type)) this.dropSlotEntry(b, e, loc);
  }

  // ---- branch ownership snapshots ----
  // Live flags are mutated while lowering a branch; without snapshots
  // a consumption on one path would hide the required drop on its
  // sibling. (The checker merges moved state the same way.) After a
  // construct, a slot owns its value only if it does so on every
  // falling-through path; a non-falling branch contributes identity.

  private flattenOwned(b: FnLower): ScopeEntry[] {
    const out: ScopeEntry[] = [];
    for (const list of b.ownedLists) out.push(...list);
    return out;
  }

  private snapshotLive(b: FnLower): boolean[] {
    return this.flattenOwned(b).map((e) => e.live);
  }

  private restoreLive(b: FnLower, flags: boolean[]): void {
    const flat = this.flattenOwned(b);
    if (flat.length !== flags.length) {
      throw new Error("internal error: ownership snapshot size mismatch in KIR lowering");
    }
    flat.forEach((e, i) => { e.live = flags[i]; });
  }

  private mergeLive(b: FnLower, sets: (boolean[] | null)[]): void {
    const flat = this.flattenOwned(b);
    flat.forEach((e, i) => {
      e.live = sets.every((s) => s === null || s[i]);
    });
  }

  lowerFunction(fn: import("./ast").FunctionDecl): KirFunction {
    const sig = this.sigs.get(fn.name)!;
    const b = new FnLower(this, fn.name, sig.returnType);
    const params: KirParam[] = [];
    for (const p of sig.params) {
      const value = b.freshValue();
      params.push({ name: p.name, type: p.type, value });
      const pBounds = this.rawSigs.get(fn.name)?.params[params.length - 1];
      const checked = this.checkBounds(b, value, pBounds, fn.params[params.length - 1]);
      const slot = b.allocSlot(p.name);
      b.emit({ op: "slot", args: [], name: slot, slotType: p.type, loc: fn.params[params.length - 1] });
      b.emit({ op: "store", args: [checked], name: slot, access: "write", loc: fn.params[params.length - 1] });
      b.bind(p.name, { slot, type: p.type, live: this.isDroppable(p.type), refined: pBounds });
      if (this.isDroppable(p.type)) this.initFlag(b, slot, fn.params[params.length - 1]);
    }
    this.lowerStmts(b, fn.body);
    this.finishFunction(b);
    return { name: fn.name, params, returnType: sig.returnType, blocks: b.blocks };
  }

  lowerMain(statements: Statement[]): KirFunction {
    const b = new FnLower(this, "__kir_main", "void");
    this.lowerStmts(b, statements);
    this.finishFunction(b);
    return { name: "__kir_main", params: [], returnType: "void", blocks: b.blocks };
  }

  private finishFunction(b: FnLower): void {
    if (!b.isDead) {
      // Fallthrough exit destroys leftover owned values (params and
      // locals not yet consumed) — same rule as an explicit return.
      this.emitAllDrops(b, { line: 1, column: 1 });
      b.emit({ op: "ret", args: [], loc: { line: 1, column: 1 } });
      b.setDead(true);
    }
    // Drop empty non-entry blocks (dead merges with no incoming code).
    b.blocks = b.blocks.filter((blk) => blk.label === "entry" || blk.instrs.length > 0);
  }

  /** Lower statements; returns whether control may fall through afterwards. */
  lowerStmts(b: FnLower, stmts: Statement[]): boolean {
    let live = true;
    for (const stmt of stmts) {
      if (!live) break; // unreachable tail: dropped (verifier-valid by construction)
      live = this.lowerStmt(b, stmt);
      if (live) this.flushTemps(b, stmt); // statement temporaries die here
      if (!live) b.setDead(true);
    }
    b.setDead(!live);
    return live;
  }

  private lowerStmt(b: FnLower, stmt: Statement): boolean {
    switch (stmt.kind) {
      case "declaration": {
        let v = this.lowerExpr(b, stmt.value, true);
        const declBounds = stmt.declaredType ? refinedBounds(stmt.declaredType.name) : undefined;
        const checkedId = this.checkBounds(b, v.id, declBounds ?? undefined, stmt);
        if (checkedId !== v.id) v = { id: checkedId, type: v.type };
        const type = stmt.declaredType ? this.resolve(stmt.declaredType.name) : v.type;
        const slot = b.allocSlot(stmt.name);
        b.emit({ op: "slot", args: [], name: slot, slotType: type, loc: stmt });
        b.emit({ op: "store", args: [v.id], name: slot, access: "write", loc: stmt });
        this.consumeTemp(b, v.id); // ownership moved into the new slot
        b.bind(stmt.name, { slot, type, live: this.isDroppable(type), refined: declBounds ?? undefined });
        if (this.isDroppable(type)) this.initFlag(b, slot, stmt);
        return true;
      }
      case "say": {
        const v0 = this.lowerExpr(b, stmt.value, false);
        const v = this.derefIfRef(b, v0);
        b.emit({ op: "print", args: [v.id], loc: stmt });
        return true;
      }
      case "expression":
        this.lowerExpr(b, stmt.value, false);
        return true;
      case "assignment":
        this.lowerAssignment(b, stmt);
        return true;
      case "return": {
        if (stmt.value) {
          let v = this.lowerExpr(b, stmt.value, true);
          const checkedId = this.checkBounds(b, v.id, this.rawSigs.get(b.name)?.returnBounds, stmt);
          if (checkedId !== v.id) v = { id: checkedId, type: v.type };
          this.consumeTemp(b, v.id); // ownership passes to the caller
          this.emitAllDrops(b, stmt); // every other live local dies here
          b.emit({ op: "ret", args: [v.id], loc: stmt });
        } else {
          this.emitAllDrops(b, stmt);
          b.emit({ op: "ret", args: [], loc: stmt });
        }
        b.setDead(true);
        return false;
      }
      case "if": {
        const cond = this.lowerExpr(b, stmt.condition, false);
        this.flushTemps(b, stmt);
        const thenL = b.freshLabel();
        const elseL = b.freshLabel();
        const mergeL = b.freshLabel();
        b.condBranch(cond, thenL, stmt.elseBranch ? elseL : mergeL, stmt);
        const before = this.snapshotLive(b);
        b.startBlock(thenL);
        b.pushScope();
        const thenLive = this.lowerStmts(b, stmt.thenBranch);
        this.popScopeDrops(b, stmt);
        const thenFlags = this.snapshotLive(b);
        this.restoreLive(b, before);
        if (thenLive) b.branchTo(mergeL, stmt);
        let elseLive = !stmt.elseBranch; // no else: the false edge falls into merge
        let elseFlags = before;
        if (stmt.elseBranch) {
          b.startBlock(elseL);
          b.pushScope();
          elseLive = this.lowerStmts(b, stmt.elseBranch);
          this.popScopeDrops(b, stmt);
          elseFlags = this.snapshotLive(b);
          this.restoreLive(b, before);
          if (elseLive) b.branchTo(mergeL, stmt);
        }
        this.mergeLive(b, [thenLive ? thenFlags : null, elseLive ? elseFlags : null]);
        b.startBlock(mergeL);
        const live = thenLive || elseLive;
        b.setDead(!live);
        return live;
      }
      case "while": {
        const headerL = b.freshLabel();
        const bodyL = b.freshLabel();
        const exitL = b.freshLabel();
        b.branchTo(headerL, stmt);
        b.startBlock(headerL);
        const cond = this.lowerExpr(b, stmt.condition, false);
        this.flushTemps(b, stmt);
        b.condBranch(cond, bodyL, exitL, stmt);
        b.startBlock(bodyL);
        const beforeBody = this.snapshotLive(b);
        b.pushScope();
        const bodyLive = this.lowerStmts(b, stmt.body);
        this.popScopeDrops(b, stmt);
        // The body may run zero times: owned afterwards only if owned
        // both before the loop and after one iteration.
        this.mergeLive(b, [beforeBody, this.snapshotLive(b)]);
        if (bodyLive) b.branchTo(headerL, stmt);
        b.startBlock(exitL);
        return true;
      }
      case "match": {
        const subj0 = this.lowerExpr(b, stmt.subject, false);
        const subj = this.derefIfRef(b, subj0);
        this.flushTemps(b, stmt);
        const enumName = underlyingType(subj.type).slice(5);
        const info = this.enums.get(enumName)!;
        const mergeL = b.freshLabel();
        let fallLive = false;
        let hasWildcard = false;
        const before = this.snapshotLive(b);
        const armFlags: (boolean[] | null)[] = [];
        const nextL = b.freshLabel();
        // Chain comparisons starting in a fresh block.
        b.branchTo(nextL, stmt);
        b.startBlock(nextL);
        for (const arm of stmt.arms) {
          if (arm.pattern === null) { hasWildcard = true; continue; }
          const armL = b.freshLabel();
          const afterL = b.freshLabel();
          const tag = b.val(`enum:${enumName}`, { op: "enumtag", args: [], name: enumName, constValue: String(info.variants.indexOf(arm.pattern.variant)) }, arm);
          const eq = b.val("bool", { op: "binop", symbol: "==", args: [subj.id, tag.id] }, arm);
          b.condBranch(eq, armL, afterL, arm);
          b.startBlock(armL);
          this.restoreLive(b, before);
          b.pushScope();
          const armLive = this.lowerStmts(b, arm.body);
          this.popScopeDrops(b, arm);
          armFlags.push(armLive ? this.snapshotLive(b) : null);
          fallLive = fallLive || armLive;
          if (armLive) b.branchTo(mergeL, arm);
          b.startBlock(afterL);
        }
        const coveredCount = new Set(stmt.arms.filter((a) => a.pattern !== null).map((a) => a.pattern!.variant)).size;
        const exhaustive = hasWildcard || coveredCount >= info.variants.length;
        const wild = stmt.arms.find((a) => a.pattern === null);
        if (wild) {
          this.restoreLive(b, before);
          b.pushScope();
          const wildLive = this.lowerStmts(b, wild.body);
          this.popScopeDrops(b, wild);
          armFlags.push(wildLive ? this.snapshotLive(b) : null);
          fallLive = fallLive || wildLive;
          if (wildLive) b.branchTo(mergeL, wild);
        } else {
          this.restoreLive(b, before);
          armFlags.push(before); // no-match edge (unreachable when exhaustive; identity flags)
          b.branchTo(mergeL, stmt);
          if (!exhaustive) fallLive = true;
        }
        this.mergeLive(b, armFlags);
        b.startBlock(mergeL);
        const live = fallLive || !exhaustive;
        if (!live && !hasWildcard) {
          // Exhaustive match whose arms all return: the no-match edge
          // into the merge is semantically unreachable, but the block
          // must exist and end with a terminator. A self-loop keeps
          // the verifier's block discipline without inventing a dummy
          // return value; execution can never reach it.
          b.emit({ op: "br", args: [], targets: [mergeL], loc: stmt });
        }
        b.setDead(!live);
        return live;
      }
      case "block": {
        b.pushScope();
        const live = this.lowerStmts(b, stmt.statements);
        this.popScopeDrops(b, stmt);
        return live;
      }
    }
  }

  private lowerAssignment(b: FnLower, stmt: Extract<Statement, { kind: "assignment" }>): void {
    const target = stmt.target;
    if (stmt.operator === "=") {
      const v = this.lowerExpr(b, stmt.value, true);
      // Self-assignment (`x = x`) leaves the value in place: no drop.
      const selfAssign =
        target.kind === "variable" && stmt.value.kind === "variable" && stmt.value.name === target.name;
      if (target.kind === "variable") {
        // Overwriting a slot destroys its previous value first (the
        // RHS is already evaluated, so borrowing reads stay valid).
        if (!selfAssign) this.dropOldSlot(b, target.name, stmt);
        const checkedId = this.checkBounds(b, v.id, b.lookup(target.name)?.refined, stmt);
        this.writePlace(b, target, checkedId, stmt);
        const e = b.lookup(target.name);
        if (e) e.live = this.isDroppable(e.type);
        if (e && this.isDroppable(e.type)) this.storeFlag(b, e, true, stmt);
      } else {
        const place = this.lowerPlace(b, target, true);
        if (this.isDroppable(place.pointee)) {
          const old = b.val(place.pointee, { op: "loadptr", args: [place.ptr.id], access: "read", rootSlot: place.rootSlot }, stmt);
          this.emitDrop(b, old, stmt);
        }
        b.emit({ op: "storeptr", args: [place.ptr.id, v.id], rootSlot: place.rootSlot, access: "write", loc: stmt });
      }
      this.consumeTemp(b, v.id);
      return;
    }
    // Compound: read current, combine, write back.
    const current = this.readPlace(b, target, false);
    const rhs = this.lowerExpr(b, stmt.value, false);
    let result: Val;
    if (stmt.operator === "+=" && underlyingType(current.type) === "string") {
      const l = this.asStringValue(b, current);
      const r = this.asStringValue(b, rhs);
      result = b.val("string", { op: "builtin", name: "str_concat", args: [l.id, r.id] }, stmt);
    } else {
      result = this.numericBinop(b, stmt.operator.slice(0, -1), current, rhs, stmt);
    }
    // The replaced value (a string buffer for `+=`) is destroyed
    // after the new value has been computed from it.
    if (this.isDroppable(current.type)) this.emitDrop(b, current, stmt);
    if (target.kind === "variable") {
      const checkedId = this.checkBounds(b, result.id, b.lookup(target.name)?.refined, stmt);
      if (checkedId !== result.id) result = { id: checkedId, type: result.type };
    }
    this.consumeTemp(b, result.id);
    this.writePlace(b, target, result.id, stmt);
  }

  private numericBinop(b: FnLower, op: string, l: Val, r: Val, loc: { line: number; column: number }): Val {
    let lv = l, rv = r;
    if (l.type !== r.type) {
      if (l.type === "i64") lv = b.val("f64", { op: "cast", args: [l.id] }, loc);
      if (r.type === "i64") rv = b.val("f64", { op: "cast", args: [r.id] }, loc);
    }
    const type: ResolvedType = lv.type === "f64" || rv.type === "f64" ? "f64" : "i64";
    return b.val(type, { op: "binop", symbol: op, args: [lv.id, rv.id] }, loc);
  }

  /** Dereference a reference-typed value to its pointee value. */
  private derefIfRef(b: FnLower, v: Val): Val {
    const r = refInfo(v.type);
    if (!r) return v;
    return b.val(r.inner, { op: "loadptr", args: [v.id], access: "read" }, { line: 1, column: 1 });
  }

  private asStringValue(b: FnLower, v: Val): Val {
    return this.derefIfRef(b, v);
  }

  /** Static type of a place-shaped expression (emits no code). */
  private placeType(b: FnLower, expr: Expr): ResolvedType {
    switch (expr.kind) {
      case "variable": {
        const s = this.slotOf(b, expr.name);
        const r = refInfo(s.type);
        return r ? r.inner : s.type;
      }
      case "field": {
        const bt = this.placeType(b, expr.object);
        const info = this.structs.get(underlyingType(bt).slice(7))!;
        return info.fields.find((f) => f.name === expr.name)!.type;
      }
      case "index":
        return arrayElemType(underlyingType(this.placeType(b, expr.object)));
      case "unary":
        return refInfo(this.exprType(b, expr.operand))!.inner;
      default:
        throw new Error(`internal error: placeType of '${expr.kind}'`);
    }
  }

  /** Static type of an expression where cheaply known (used only for
   *  place typing through dereferences). */
  private exprType(b: FnLower, expr: Expr): ResolvedType {
    switch (expr.kind) {
      case "variable":
        return this.slotOf(b, expr.name).type;
      case "field":
        if (expr.object.kind === "variable" && this.enums.has(expr.object.name) && !b.lookup(expr.object.name)) {
          return `enum:${expr.object.name}`;
        }
        return this.placeType(b, expr);
      case "index": {
        const bt = this.exprType(b, expr.object);
        return underlyingType(bt) === "string" ? "string" : arrayElemType(underlyingType(bt));
      }
      case "unary":
        return expr.operator === "*" ? refInfo(this.exprType(b, expr.operand))!.inner : this.exprType(b, expr.operand);
      case "call": {
        if (BUILTIN_NAMES.includes(expr.callee)) {
          switch (expr.callee) {
            case "slice": case "sha256": return "string";
            case "len": case "chars": return "i64";
            case "abs": case "min": case "max": return this.exprType(b, expr.args[0]);
            case "i64": return "i64";
            case "f64": return "f64";
            case "recv": return underlyingType(this.exprType(b, expr.args[0])).slice(5);
            case "dup": return this.exprType(b, expr.args[0]);
            default: return "void"; // send, join, drop
          }
        }
        return this.sigs.get(expr.callee)!.returnType;
      }
      default:
        throw new Error(`internal error: exprType of '${expr.kind}'`);
    }
  }

  private slotOf(b: FnLower, name: string): { slot: string; type: ResolvedType } {
    const s = b.lookup(name);
    if (!s) throw new Error(`internal error: unbound variable '${name}' in KIR lowering`);
    return s;
  }

  /** Address of a place. Checker guarantees place validity for checked programs. */
  private lowerPlace(b: FnLower, expr: Expr, mutable: boolean): Place {
    switch (expr.kind) {
      case "variable": {
        const s = this.slotOf(b, expr.name);
        const r = refInfo(s.type);
        if (r) {
          // Reference variable: the place is its pointee; value is the loaded pointer.
          const ptr = b.val(s.type, { op: "load", args: [], name: s.slot, access: "read" }, expr);
          return { ptr, pointee: r.inner };
        }
        const ptr = b.val(`${mutable ? "&mut " : "&"}${s.type}`, { op: "addr", symbol: "slot", args: [], name: s.slot, access: "read" }, expr);
        return { ptr, pointee: s.type, rootSlot: s.slot };
      }
      case "field": {
        const base = this.lowerPlace(b, expr.object, mutable);
        const info = this.structs.get(underlyingType(base.pointee).slice(7))!;
        const idx = info.fields.findIndex((f) => f.name === expr.name);
        const fieldType = info.fields[idx].type;
        // Mutability mirrors the base pointer (address through &mut is &mut).
        const mut = refInfo(base.ptr.type)?.mutable ?? false;
        const ptr = b.val(`${mut ? "&mut " : "&"}${fieldType}`, { op: "addr", symbol: "field", args: [base.ptr.id], fieldIndex: idx, rootSlot: base.rootSlot, access: "read" }, expr);
        return { ptr, pointee: fieldType, rootSlot: base.rootSlot };
      }
      case "index": {
        const base = this.lowerPlace(b, expr.object, mutable);
        if (underlyingType(base.pointee) === "string") {
          throw new Error("internal error: string element used as a place in KIR lowering");
        }
        const idx = this.lowerExpr(b, expr.index, false);
        const elem = arrayElemType(underlyingType(base.pointee));
        const mut = refInfo(base.ptr.type)?.mutable ?? false;
        const ptr = b.val(`${mut ? "&mut " : "&"}${elem}`, { op: "addr", symbol: "index", args: [base.ptr.id, idx.id], rootSlot: base.rootSlot, access: "read" }, expr);
        return { ptr, pointee: elem, rootSlot: base.rootSlot };
      }
      case "unary": {
        if (expr.operator !== "*") throw new Error("internal error: non-place unary in KIR place lowering");
        const ptr = this.lowerExpr(b, expr.operand, false);
        return { ptr, pointee: refInfo(ptr.type)!.inner };
      }
      default:
        throw new Error(`internal error: '${expr.kind}' is not a place in KIR lowering`);
    }
  }

  private isPlaceShaped(expr: Expr): boolean {
    switch (expr.kind) {
      case "variable": return true;
      case "field": return this.isPlaceShaped(expr.object);
      case "index": return this.isPlaceShaped(expr.object);
      case "unary": return expr.operator === "*";
      default: return false;
    }
  }

  private readPlace(b: FnLower, expr: Expr, moveCtx: boolean): Val {
    if (expr.kind === "variable") {
      const s = this.slotOf(b, expr.name);
      const access: KirAccess = moveCtx && !this.isCopy(s.type) ? "move" : "read";
      const v = b.val(s.type, { op: "load", args: [], name: s.slot, access }, expr);
      // A move transfers ownership out of the slot: clear the drop
      // flag so a later guarded scope-exit drop skips this path
      // (on paths where the move did not execute, the flag stays
      // set and the value is destroyed there).
      if (access === "move") {
        const e = b.lookup(expr.name);
        if (e) e.live = false;
        if (e && this.isDroppable(e.type)) this.storeFlag(b, e, false, expr);
      }
      return v;
    }
    if ((expr.kind === "field" || expr.kind === "index") && !this.isPlaceShaped(expr.object)) {
      // Rvalue base (e.g. a call result): materialise in a temp slot.
      const obj0 = this.lowerExpr(b, expr.object, false);
      const obj = this.derefIfRef(b, obj0);
      const slot = b.allocSlot("proj_tmp");
      b.emit({ op: "slot", args: [], name: slot, slotType: obj.type, loc: expr });
      b.emit({ op: "store", args: [obj.id], name: slot, access: "write", loc: expr });
      // The temp slot now owns the base value — unless it was just
      // dereferenced from a reference, making it a borrowed copy that
      // must not be destroyed here.
      if (obj0.type === obj.type) {
        b.trackTempSlot(slot, obj.type, this.isDroppable(obj.type));
        if (this.isDroppable(obj.type)) this.initFlag(b, slot, expr);
        this.consumeTemp(b, obj0.id);
      }
      const base = b.val(`&${obj.type}`, { op: "addr", symbol: "slot", args: [], name: slot, access: "read" }, expr);
      let ptr: Val;
      let pointee: ResolvedType;
      if (expr.kind === "field") {
        const info = this.structs.get(underlyingType(obj.type).slice(7))!;
        const idx = info.fields.findIndex((f) => f.name === expr.name);
        pointee = info.fields[idx].type;
        ptr = b.val(`&${pointee}`, { op: "addr", symbol: "field", args: [base.id], fieldIndex: idx, rootSlot: slot, access: "read" }, expr);
      } else {
        const idxVal = this.lowerExpr(b, expr.index, false);
        pointee = arrayElemType(underlyingType(obj.type));
        ptr = b.val(`&${pointee}`, { op: "addr", symbol: "index", args: [base.id, idxVal.id], rootSlot: slot, access: "read" }, expr);
      }
      const access: KirAccess = moveCtx && !this.isCopy(pointee) ? "move" : "read";
      return b.val(pointee, { op: "loadptr", args: [ptr.id], access, rootSlot: slot }, expr);
    }
    const place = this.lowerPlace(b, expr, false);
    const access: KirAccess = moveCtx && !this.isCopy(place.pointee) ? "move" : "read";
    return b.val(place.pointee, { op: "loadptr", args: [place.ptr.id], access, rootSlot: place.rootSlot }, expr);
  }

  private writePlace(b: FnLower, target: Expr, valueId: number, loc: { line: number; column: number }): void {
    if (target.kind === "variable") {
      const s = this.slotOf(b, target.name);
      b.emit({ op: "store", args: [valueId], name: s.slot, access: "write", loc });
      return;
    }
    const place = this.lowerPlace(b, target, true);
    b.emit({ op: "storeptr", args: [place.ptr.id, valueId], rootSlot: place.rootSlot, access: "write", loc });
  }

  /** Lower an expression; `moveCtx` marks a root load as an ownership transfer. */
  lowerExpr(b: FnLower, expr: Expr, moveCtx: boolean): Val {
    switch (expr.kind) {
      case "number":
        return expr.isFloat
          ? b.val("f64", { op: "const", args: [], constType: "f64", constValue: String(expr.value) }, expr)
          : b.val("i64", { op: "const", args: [], constType: "i64", constValue: BigInt(expr.raw).toString() }, expr);
      case "string":
        return b.val("string", { op: "const", args: [], constType: "string", constValue: JSON.stringify(expr.value) }, expr);
      case "bool":
        return b.val("bool", { op: "const", args: [], constType: "bool", constValue: expr.value ? "true" : "false" }, expr);
      case "variable":
      case "field": {
        // Enum variant: EnumName.Variant with no variable of that name.
        if (expr.kind === "field" && expr.object.kind === "variable") {
          const enumName = expr.object.name;
          if (this.enums.has(enumName) && !b.lookup(enumName)) {
            const info = this.enums.get(enumName)!;
            return b.val(`enum:${enumName}`, { op: "enumtag", args: [], name: enumName, constValue: String(info.variants.indexOf(expr.name)) }, expr);
          }
        }
        return this.readPlace(b, expr, moveCtx);
      }
      case "index": {
        if (this.isPlaceShaped(expr.object)) {
          // Real place: string indexing reads a code point; array
          // indexing addresses the element in place (no copying temp,
          // which would duplicate ownership of string elements).
          if (underlyingType(this.placeType(b, expr.object)) === "string") {
            const s = this.asStringValue(b, this.lowerExpr(b, expr.object, false));
            const idx = this.lowerExpr(b, expr.index, false);
            return this.fresh(b, b.val("string", { op: "builtin", name: "str_at", args: [s.id, idx.id] }, expr));
          }
          return this.readPlace(b, expr, moveCtx);
        }
        const obj0 = this.lowerExpr(b, expr.object, false);
        if (underlyingType(obj0.type) === "string") {
          const s = this.asStringValue(b, obj0);
          const idx = this.lowerExpr(b, expr.index, false);
          return this.fresh(b, b.val("string", { op: "builtin", name: "str_at", args: [s.id, idx.id] }, expr));
        }
        const idx = this.lowerExpr(b, expr.index, false);
        const obj = this.derefIfRef(b, obj0);
        // Array read through a temporary slot (rvalue base only).
        const slot = b.allocSlot("idx_tmp");
        b.emit({ op: "slot", args: [], name: slot, slotType: obj.type, loc: expr });
        b.emit({ op: "store", args: [obj.id], name: slot, access: "write", loc: expr });
        if (obj0.type === obj.type) {
          b.trackTempSlot(slot, obj.type, this.isDroppable(obj.type));
          if (this.isDroppable(obj.type)) this.initFlag(b, slot, expr);
          this.consumeTemp(b, obj0.id);
        }
        const base = b.val(`&${obj.type}`, { op: "addr", symbol: "slot", args: [], name: slot, access: "read" }, expr);
        const elem = arrayElemType(underlyingType(obj.type));
        const ptr = b.val(`&${elem}`, { op: "addr", symbol: "index", args: [base.id, idx.id], rootSlot: slot, access: "read" }, expr);
        const access: KirAccess = moveCtx && !this.isCopy(elem) ? "move" : "read";
        return b.val(elem, { op: "loadptr", args: [ptr.id], access, rootSlot: slot }, expr);
      }
      case "unary": {
        if (expr.operator === "*") return this.readPlace(b, expr, moveCtx);
        const v = this.lowerExpr(b, expr.operand, false);
        if (expr.operator === "-") return b.val(v.type, { op: "unop", symbol: "-", args: [v.id] }, expr);
        return b.val("bool", { op: "unop", symbol: "!", args: [v.id] }, expr);
      }
      case "reference": {
        const place = this.lowerPlace(b, expr.operand, expr.mutable);
        return place.ptr;
      }
      case "structLiteral": {
        const info = this.structs.get(expr.typeName)!;
        const byName = new Map(expr.fields.map((f) => [f.name, f.value]));
        const args: number[] = [];
        const fieldBounds = this.rawStructFields.get(expr.typeName);
        for (let fi = 0; fi < info.fields.length; fi++) {
          const f = info.fields[fi];
          let v = this.lowerExpr(b, byName.get(f.name)!, true);
          const checkedId = this.checkBounds(b, v.id, fieldBounds?.[fi], expr);
          if (checkedId !== v.id) v = { id: checkedId, type: v.type };
          this.consumeTemp(b, v.id); // field values move into the struct
          args.push(v.id);
        }
        return this.fresh(b, b.val(`struct:${expr.typeName}`, { op: "structlit", args, name: expr.typeName }, expr));
      }
      case "arrayLiteral": {
        const elems = expr.elements.map((e) => this.lowerExpr(b, e, true));
        for (const e of elems) this.consumeTemp(b, e.id); // elements move into the array
        const elemType = elems[0].type;
        return this.fresh(b, b.val(`arr:${elemType}:${elems.length}`, { op: "arraylit", args: elems.map((e) => e.id) }, expr));
      }
      case "binary":
        return this.lowerBinary(b, expr);
      case "call":
        return this.lowerCall(b, expr);
      case "spawn": {
        const sig = this.sigs.get(expr.name)!;
        const args = expr.args.map((a, i) => {
          const move = !this.isCopy(sig.params[i].type);
          const v = this.lowerExpr(b, a, move);
          if (move) this.consumeTemp(b, v.id); // ownership moves into the task
          return this.checkBounds(b, v.id, this.rawSigs.get(expr.name)?.params[i], expr);
        });
        return this.fresh(b, b.val("task", { op: "spawn", args, name: expr.name }, expr));
      }
      case "chanCreate": {
        const elem = this.resolve(expr.elem);
        return this.fresh(b, b.val(`chan:${elem}`, { op: "builtin", name: "chan_create", args: [], constValue: elem }, expr));
      }
      case "methodCall":
        // Unreachable: the checker desugars method calls to plain calls.
        throw new Error("internal error: methodCall reached KIR lowering without checker desugaring");
    }
  }

  private lowerBinary(b: FnLower, expr: Extract<Expr, { kind: "binary" }>): Val {
    const op = expr.operator;
    if (op === "&&" || op === "||") {
      const slot = b.allocSlot("logic_tmp");
      b.emit({ op: "slot", args: [], name: slot, slotType: "bool", loc: expr });
      const l = this.lowerExpr(b, expr.left, false);
      const rhsL = b.freshLabel();
      const shortL = b.freshLabel();
      const mergeL = b.freshLabel();
      b.condBranch(l, op === "&&" ? rhsL : shortL, op === "&&" ? shortL : rhsL, expr);
      b.startBlock(rhsL);
      const r = this.lowerExpr(b, expr.right, false);
      b.emit({ op: "store", args: [r.id], name: slot, access: "write", loc: expr });
      // Temporaries created on this edge die here, before the merge
      // (their definitions do not dominate the merge block).
      this.flushTemps(b, expr);
      b.branchTo(mergeL, expr);
      b.startBlock(shortL);
      const shortVal = op === "&&" ? "false" : "true";
      const c = b.val("bool", { op: "const", args: [], constType: "bool", constValue: shortVal }, expr);
      b.emit({ op: "store", args: [c.id], name: slot, access: "write", loc: expr });
      b.branchTo(mergeL, expr);
      b.startBlock(mergeL);
      return b.val("bool", { op: "load", args: [], name: slot, access: "read" }, expr);
    }
    const l0 = this.lowerExpr(b, expr.left, false);
    const r0 = this.lowerExpr(b, expr.right, false);
    const lUnder = underlyingType(l0.type);
    const rUnder = underlyingType(r0.type);
    if (lUnder === "string" && rUnder === "string" && (op === "+" || op === "==" || op === "!=")) {
      const l = this.asStringValue(b, l0);
      const r = this.asStringValue(b, r0);
      if (op === "+") return this.fresh(b, b.val("string", { op: "builtin", name: "str_concat", args: [l.id, r.id] }, expr));
      const eq = b.val("bool", { op: "builtin", name: "str_eq", args: [l.id, r.id] }, expr);
      return op === "==" ? eq : b.val("bool", { op: "unop", symbol: "!", args: [eq.id] }, expr);
    }
    if (op === "==" || op === "!=" || op === "<" || op === "<=" || op === ">" || op === ">=") {
      let lv = l0, rv = r0;
      if (NUMERIC_SET.has(l0.type) && NUMERIC_SET.has(r0.type) && l0.type !== r0.type) {
        if (l0.type === "i64") lv = b.val("f64", { op: "cast", args: [l0.id] }, expr);
        if (r0.type === "i64") rv = b.val("f64", { op: "cast", args: [r0.id] }, expr);
      }
      return b.val("bool", { op: "binop", symbol: op, args: [lv.id, rv.id] }, expr);
    }
    return this.numericBinop(b, op, l0, r0, expr);
  }

  private lowerCall(b: FnLower, expr: Extract<Expr, { kind: "call" }>): Val {
    const name = expr.callee;
    if (BUILTIN_NAMES.includes(name)) return this.lowerBuiltin(b, name, expr);
    const sig = this.sigs.get(name)!;
    const args = expr.args.map((a, i) => {
      const move = !this.isCopy(sig.params[i].type);
      const v = this.lowerExpr(b, a, move);
      if (move) this.consumeTemp(b, v.id); // callee owns the argument now
      return this.checkBounds(b, v.id, this.rawSigs.get(name)?.params[i], expr);
    });
    if (sig.returnType === "void") {
      b.emit({ op: "call", args, name, loc: expr });
      return { id: -1, type: "void" };
    }
    return this.fresh(b, b.val(sig.returnType, { op: "call", args, name }, expr));
  }

  private lowerBuiltin(b: FnLower, name: string, expr: Extract<Expr, { kind: "call" }>): Val {
    const arg = (i: number, move: boolean): Val => this.lowerExpr(b, expr.args[i], move);
    switch (name) {
      case "len": {
        const a = arg(0, false);
        if (isArrayType(a.type)) {
          return b.val("i64", { op: "const", args: [], constType: "i64", constValue: String(arrayLenOf(underlyingType(a.type))) }, expr);
        }
        const s = this.asStringValue(b, a);
        return b.val("i64", { op: "builtin", name: "len", args: [s.id] }, expr);
      }
      case "chars": {
        const s = this.asStringValue(b, arg(0, false));
        return b.val("i64", { op: "builtin", name: "chars", args: [s.id] }, expr);
      }
      case "slice": {
        const s = this.asStringValue(b, arg(0, false));
        const args = [s.id, arg(1, false).id];
        if (expr.args.length === 3) args.push(arg(2, false).id);
        return this.fresh(b, b.val("string", { op: "builtin", name: "slice", args }, expr));
      }
      case "sha256": {
        const s = this.asStringValue(b, arg(0, false));
        return this.fresh(b, b.val("string", { op: "builtin", name: "sha256", args: [s.id] }, expr));
      }
      case "abs": {
        const a = arg(0, false);
        return b.val(a.type, { op: "builtin", name: "abs", args: [a.id] }, expr);
      }
      case "min": case "max": {
        const x = arg(0, false);
        const y = arg(1, false);
        let xv = x, yv = y;
        if (x.type !== y.type && x.type === "i64") xv = b.val("f64", { op: "cast", args: [x.id] }, expr);
        if (x.type !== y.type && y.type === "i64") yv = b.val("f64", { op: "cast", args: [y.id] }, expr);
        return b.val(xv.type, { op: "builtin", name, args: [xv.id, yv.id] }, expr);
      }
      case "i64": case "f64": {
        const a = arg(0, false);
        if (a.type === name) return a;
        return b.val(name, { op: "cast", args: [a.id] }, expr);
      }
      case "send": {
        const ch = arg(0, false);
        const elem = ch.type.slice(5);
        const v = arg(1, !this.isCopy(elem));
        if (!this.isCopy(elem)) this.consumeTemp(b, v.id); // the channel owns it now
        b.emit({ op: "builtin", name: "send", args: [ch.id, v.id], loc: expr });
        return { id: -1, type: "void" };
      }
      case "recv": {
        const ch = arg(0, false);
        return this.fresh(b, b.val(ch.type.slice(5), { op: "builtin", name: "recv", args: [ch.id] }, expr));
      }
      case "join": {
        const t = arg(0, true);
        this.consumeTemp(b, t.id);
        b.emit({ op: "builtin", name: "join", args: [t.id], loc: expr });
        return { id: -1, type: "void" };
      }
      case "dup": {
        const ch = arg(0, false);
        return this.fresh(b, b.val(ch.type, { op: "builtin", name: "dup", args: [ch.id] }, expr));
      }
      case "drop": {
        const v = arg(0, true);
        this.emitDrop(b, v, expr);
        return { id: -1, type: "void" };
      }
      case "isSome": case "isNone": case "isOk": case "isErr": {
        const c = arg(0, false); // borrow: container stays live
        return b.val("bool", { op: "builtin", name, args: [c.id] }, expr);
      }
      case "unwrapOr": {
        const c = arg(0, true);
        const d = arg(1, true);
        this.consumeTemp(b, c.id); // container (and fallback) ownership
        this.consumeTemp(b, d.id); // passes to the builtin
        return this.fresh(b, b.val(d.type, { op: "builtin", name: "unwrapOr", args: [c.id, d.id] }, expr));
      }
      default:
        throw new Error(`internal error: unhandled builtin '${name}' in KIR lowering`);
    }
  }
}

const NUMERIC_SET = new Set(["i64", "f64"]);

/**
 * Lower a checked program to KIR. The program is re-checked first so
 * lowering always starts from a well-typed AST; callers should still
 * run verifyKir on the result (emitC/emitLLVM do, as a gate).
 */
export function lowerToKir(program: Program): KirModule {
  checkProgram(program);
  const lowerer = new Lowerer(program);
  const functions: KirFunction[] = program.functions.filter((fn) => !fn.typeParams?.length).map((fn) => lowerer.lowerFunction(fn));
  functions.push(lowerer.lowerMain(program.statements));
  return {
    structs: [...lowerer.structs.values()],
    enums: [...lowerer.enums.values()],
    functions,
  };
}

/**
 * Codegen gate: lower + verify, throwing KRY0002 on invalid IR.
 * Backends call this before emitting native code so invalid IR can
 * never reach code generation. Returns the verified module.
 */
export function assertKirVerified(program: Program): KirModule {
  const mod = lowerToKir(program);
  const verdict = verifyKir(mod);
  if (!verdict.ok) {
    throw new KryptonError(
      `Internal compiler error: KIR verification failed (${verdict.errors[0] ?? "unknown"})`,
      1, 1, "KRY0002",
    );
  }
  return mod;
}

/**
 * Lower, verify, and (for `release`) optimise + re-verify. This is
 * the single gate every native backend goes through: unoptimised
 * KIR for `debug`, constant-folded/CSE'd/DCE'd KIR for `release`
 * (machine-code optimisation to `-O2` still happens in Clang; the
 * KIR passes remove dead pure work before code generation, and the
 * re-verification guarantees the optimiser cannot smuggle invalid
 * IR into a backend).
 */
export function lowerCheckedKir(program: Program, optimization: "debug" | "release" = "debug"): KirModule {
  const mod = lowerToKir(program);
  const verdict = verifyKir(mod);
  if (!verdict.ok) {
    throw new KryptonError(
      `Internal compiler error: KIR verification failed (${verdict.errors[0] ?? "unknown"})`,
      1, 1, "KRY0002",
    );
  }
  if (optimization !== "release") return mod;
  const optimized = optimizeKir(mod);
  const optVerdict = verifyKir(optimized);
  if (!optVerdict.ok) {
    throw new KryptonError(
      `Internal compiler error: KIR verification failed after optimisation (${optVerdict.errors[0] ?? "unknown"})`,
      1, 1, "KRY0002",
    );
  }
  return optimized;
}

// ---------------------------------------------------------------------------
// Optimizer passes (semantics-preserving by construction: pure ops only)
// ---------------------------------------------------------------------------

function wrapI64(x: bigint): bigint {
  return BigInt.asIntN(64, x);
}

interface ConstVal { type: ResolvedType; value: string }

function constOf(instr: KirInstr): ConstVal | undefined {
  if (instr.op === "enumtag") return { type: instr.resultType ?? "", value: instr.constValue ?? "" };
  if (instr.op !== "const") return undefined;
  return { type: instr.constType ?? "", value: instr.constValue ?? "" };
}

/** Evaluate a pure binop/unop/cast on constants; undefined = do not fold. */
function foldPure(instr: KirInstr, operands: ConstVal[]): ConstVal | undefined {
  const i64 = (c: ConstVal): bigint => BigInt(c.value);
  const f64 = (c: ConstVal): number => Number(c.value);
  const wrap = (v: bigint): ConstVal => ({ type: "i64", value: wrapI64(v).toString() });
  if (instr.op === "unop") {
    const a = operands[0];
    if (instr.symbol === "-" && a.type === "i64") return wrap(-i64(a));
    if (instr.symbol === "-" && a.type === "f64") return { type: "f64", value: String(-f64(a)) };
    if (instr.symbol === "!" && a.type === "bool") return { type: "bool", value: a.value === "true" ? "false" : "true" };
    return undefined;
  }
  if (instr.op === "cast") {
    const a = operands[0];
    if (a.type === "i64" && instr.resultType === "f64") return { type: "f64", value: String(Number(i64(a))) };
    if (a.type === "f64" && instr.resultType === "i64") {
      const n = f64(a);
      if (!Number.isFinite(n)) return undefined;
      return wrap(BigInt(Math.trunc(n)));
    }
    return undefined;
  }
  if (instr.op !== "binop") return undefined;
  const [a, b] = operands;
  const op = instr.symbol ?? "";
  const bool = (v: boolean): ConstVal => ({ type: "bool", value: v ? "true" : "false" });
  if (a.type === "i64" && b.type === "i64") {
    const x = i64(a), y = i64(b);
    switch (op) {
      case "+": return wrap(x + y);
      case "-": return wrap(x - y);
      case "*": return wrap(x * y);
      case "/": return y === 0n || (x === -(2n ** 63n) && y === -1n) ? undefined : wrap(x / y);
      case "%": return y === 0n || (x === -(2n ** 63n) && y === -1n) ? undefined : wrap(x % y);
      case "<": return bool(x < y);
      case "<=": return bool(x <= y);
      case ">": return bool(x > y);
      case ">=": return bool(x >= y);
      case "==": return bool(x === y);
      case "!=": return bool(x !== y);
    }
  }
  if (a.type === "f64" && b.type === "f64") {
    const x = f64(a), y = f64(b);
    switch (op) {
      case "+": return { type: "f64", value: String(x + y) };
      case "-": return { type: "f64", value: String(x - y) };
      case "*": return { type: "f64", value: String(x * y) };
      case "/": return { type: "f64", value: String(x / y) };
      case "<": return bool(x < y);
      case "<=": return bool(x <= y);
      case ">": return bool(x > y);
      case ">=": return bool(x >= y);
      case "==": return bool(x === y);
      case "!=": return bool(x !== y);
    }
  }
  if (a.type === "bool" && b.type === "bool" && (op === "==" || op === "!=")) {
    return bool(op === "==" ? a.value === b.value : a.value !== b.value);
  }
  if (a.type.startsWith("enum:") && a.type === b.type && (op === "==" || op === "!=")) {
    const eq = a.value === b.value;
    return bool(op === "==" ? eq : !eq);
  }
  return undefined;
}

function foldConstants(fn: KirFunction): void {
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 100) {
    changed = false;
    const consts = new Map<number, ConstVal>();
    for (const block of fn.blocks) {
      for (const instr of block.instrs) {
        const c = constOf(instr);
        if (c && instr.result !== undefined) consts.set(instr.result, c);
      }
    }
    for (const block of fn.blocks) {
      for (const instr of block.instrs) {
        if (instr.op !== "binop" && instr.op !== "unop" && instr.op !== "cast") continue;
        if (instr.result === undefined) continue;
        const operands: ConstVal[] = [];
        let allConst = true;
        for (const a of instr.args) {
          const cv = consts.get(a);
          if (!cv) { allConst = false; break; }
          operands.push(cv);
        }
        if (!allConst) continue;
        const folded = foldPure(instr, operands);
        if (!folded) continue;
        // enumtag folds to a typed const only for enum==enum comparisons
        // handled above via ConstVal carrying the enum type; a bare
        // enumtag result replaced by `const` would lose its type, so
        // only fold when the result type is a scalar const type.
        if (!["i64", "f64", "bool"].includes(folded.type)) continue;
        instr.op = "const";
        instr.constType = folded.type;
        instr.constValue = folded.value;
        instr.symbol = undefined;
        instr.args = [];
        consts.set(instr.result, folded);
        changed = true;
      }
    }
  }
}

const PURE_OPS = new Set(["binop", "unop", "cast", "const"]);

/**
 * Block-local common-subexpression elimination: pure operations with
 * identical operands, plus load value-numbering (a repeated load of a
 * slot with no intervening store/call/storeptr reuses the first load).
 * Conservative invalidation keeps this sound under aliasing.
 */
function cseBlocks(fn: KirFunction): void {
  for (const block of fn.blocks) {
    const seen = new Map<string, number>();
    const subst = new Map<number, number>();
    const loadVersion = new Map<string, number>();
    const kept: KirInstr[] = [];
    for (const instr of block.instrs) {
      instr.args = instr.args.map((a) => subst.get(a) ?? a);
      if (instr.op === "load" && instr.result !== undefined && instr.name !== undefined) {
        const prev = loadVersion.get(instr.name);
        if (prev !== undefined) {
          subst.set(instr.result, prev);
          continue;
        }
        loadVersion.set(instr.name, instr.result);
        kept.push(instr);
        continue;
      }
      if (instr.op === "store" && instr.name !== undefined) loadVersion.delete(instr.name);
      if (instr.op === "storeptr" || instr.op === "call" || instr.op === "spawn" || instr.op === "builtin" || instr.op === "drop") {
        loadVersion.clear();
      }
      if (PURE_OPS.has(instr.op) && instr.result !== undefined) {
        const key = `${instr.op}|${instr.symbol ?? ""}|${instr.resultType}|${instr.constType ?? ""}|${instr.constValue ?? ""}|${instr.args.join(",")}`;
        const prev = seen.get(key);
        if (prev !== undefined) {
          subst.set(instr.result, prev);
          continue; // drop the duplicate definition
        }
        seen.set(key, instr.result);
      }
      kept.push(instr);
    }
    block.instrs = kept;
  }
}

/** Dead-code elimination: remove unused pure definitions to a fixpoint. */
function deadCodeElimination(fn: KirFunction): void {
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 100) {
    changed = false;
    const used = new Set<number>();
    for (const block of fn.blocks) {
      for (const instr of block.instrs) for (const a of instr.args) used.add(a);
    }
    for (const block of fn.blocks) {
      const before = block.instrs.length;
      block.instrs = block.instrs.filter(
        (instr) => !(PURE_OPS.has(instr.op) && instr.result !== undefined && !used.has(instr.result)),
      );
      if (block.instrs.length !== before) changed = true;
    }
  }
}

/**
 * Optimize a KIR module: constant folding, block-local CSE, and
 * dead-code elimination. Only pure operations are folded/removed,
 * so program semantics are preserved by construction; callers can
 * (and the gate does) re-verify the result.
 */
export function optimizeKir(mod: KirModule): KirModule {
  const m: KirModule = structuredClone(mod);
  for (const fn of m.functions) {
    foldConstants(fn);
    cseBlocks(fn);
    deadCodeElimination(fn);
  }
  return m;
}

// ---------------------------------------------------------------------------
// Text printer (stable dump for tests, tooling, and debugging)
// ---------------------------------------------------------------------------

export function printKir(mod: KirModule): string {
  const lines: string[] = [
    `;; Krypton IR (KIR) v${KIR_VERSION} — typed intermediate representation`,
    ";; verify with verifyKir; invalid modules never reach code generation",
    "",
  ];
  const structNames = new Map(mod.structs.map((s) => [s.name, s]));
  for (const s of mod.structs) {
    lines.push(`struct ${s.name} { ${s.fields.map((f) => `${f.name}: ${f.type}`).join(", ")} }`);
  }
  for (const e of mod.enums) {
    lines.push(`enum ${e.name} { ${e.variants.join(", ")} }`);
  }
  if (mod.structs.length || mod.enums.length) lines.push("");
  for (const fn of mod.functions) {
    const params = fn.params.map((p) => `${p.name}: ${p.type}`).join(", ");
    lines.push(`fn ${fn.name}(${params}) -> ${fn.returnType} {`);
    for (const block of fn.blocks) {
      lines.push(`${block.label}:`);
      for (const instr of block.instrs) lines.push(`  ${printInstr(instr, structNames)}`);
    }
    lines.push("}", "");
  }
  return lines.join("\n");
}

function printInstr(instr: KirInstr, structs: Map<string, { fields: { name: string; type: ResolvedType }[] }>): string {
  const v = (id: number): string => `%v${id}`;
  const args = instr.args.map(v).join(", ");
  const access = instr.access && instr.access !== "read" ? ` (${instr.access})` : instr.access === "read" && (instr.op === "load" || instr.op === "loadptr") ? " (read)" : "";
  const res = instr.result !== undefined ? `${v(instr.result)} = ` : "";
  switch (instr.op) {
    case "const": return `${res}const ${instr.constType} ${instr.constValue}`;
    case "binop": return `${res}binop ${instr.symbol} ${args} : ${instr.resultType}${access}`;
    case "unop": return `${res}unop ${instr.symbol} ${args} : ${instr.resultType}${access}`;
    case "cast": return `${res}cast ${args} : ${instr.resultType}`;
    case "call": return `${res}call @${instr.name}(${args})${instr.resultType && instr.resultType !== "void" ? ` : ${instr.resultType}` : ""}`;
    case "builtin": return `${res}builtin ${instr.name}(${args})${instr.resultType && instr.resultType !== "void" ? ` : ${instr.resultType}` : ""}${instr.name === "chan_create" || instr.name === "checkrange" ? ` <${instr.constValue}>` : ""}`;
    case "slot": return `slot ${instr.name} : ${instr.slotType}`;
    case "load": return `${res}load ${instr.name} : ${instr.resultType}${access}`;
    case "store": return `store ${instr.name}, ${args}`;
    case "addr":
      if (instr.symbol === "slot") return `${res}addr.slot ${instr.name} : ${instr.resultType}${access}`;
      if (instr.symbol === "field") return `${res}addr.field ${args}, ${instr.fieldIndex} : ${instr.resultType}${access}`;
      return `${res}addr.index ${args} : ${instr.resultType}${access}`;
    case "loadptr": return `${res}loadptr ${args} : ${instr.resultType}${access}`;
    case "storeptr": return `storeptr ${args}${access}`;
    case "structlit": return `${res}structlit ${instr.name}(${args}) : ${instr.resultType}`;
    case "arraylit": return `${res}arraylit(${args}) : ${instr.resultType}`;
    case "enumtag": return `${res}enumtag ${instr.name}.${instr.constValue} : ${instr.resultType}`;
    case "print": return `print ${args}`;
    case "spawn": return `${res}spawn @${instr.name}(${args}) : task`;
    case "drop": return `drop ${args} : ${instr.resultType}`;
    case "br": return `br ${(instr.targets ?? []).join(", ")}`;
    case "condbr": return `condbr ${args}, ${(instr.targets ?? []).join(", ")}`;
    case "ret": return instr.args.length ? `ret ${args}` : "ret";
    default: return `${instr.op} ${args}`;
  }
}

