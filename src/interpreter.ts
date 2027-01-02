import { EnumDecl, Expr, FunctionDecl, Program, ResolvedType, Statement } from "./ast";
import { checkProgram, CheckOptions, isReferenceType } from "./semantic";
import { KryptonError } from "./token";

/**
 * Tree-walking development interpreter (v0.3).
 *
 * Values are typed: i64 as bigint (truncating division matches native
 * code), structs as field maps with value semantics (copied on
 * store/pass/assign), unit enums as variant-name strings, and
 * references as pointers to the scope/field slot they borrow, so
 * writes through &mut are visible to the owner. The checker has
 * already validated ownership/borrowing; the interpreter trusts it.
 *
 * Concurrency (v0.3) runs on a cooperative generator scheduler (see
 * Scheduler above): each spawned task executes on its own Interpreter
 * instance, sharing only channel queues and the output sink.
 */
type StructValue = { kind: "struct"; typeName: string; fields: Map<string, TypedValue> };
type RefValue = { kind: "ref"; container: Map<string, TypedValue> | TypedValue[]; key: string | number };
interface ChanState { queue: TypedValue[] }
type Value = bigint | number | string | boolean | StructValue | RefValue | ChanState | Task | TypedValue[] | undefined;

/** Read/write through a RefValue (scope/field maps or array element slots). */
function refGet(ref: RefValue): TypedValue | undefined {
  return Array.isArray(ref.container) ? ref.container[ref.key as number] : ref.container.get(ref.key as string);
}

function refSet(ref: RefValue, v: TypedValue): void {
  if (Array.isArray(ref.container)) ref.container[ref.key as number] = v;
  else ref.container.set(ref.key as string, v);
}

/** Scheduler messages: a task yields when it cannot progress further. */
type YieldMsg = { op: "recv"; chan: ChanState } | { op: "join"; task: Task };

interface Task {
  id: number;
  gen: Generator<YieldMsg, TypedValue>;
  done: boolean;
  result: TypedValue;
  wait: { kind: "recv"; chan: ChanState } | { kind: "join"; target: Task } | null;
  line: number;
  column: number;
}

const VOID_VALUE: TypedValue = { type: "void", value: undefined };

/** Tombstone stored in a scope slot whose owning value was transferred
 *  (moved) or destroyed (Stage 3 deterministic destruction). The
 *  checker rejects later reads statically; this is a runtime backstop
 *  and lets scope cleanup skip the slot (ownership lives elsewhere). */
const MOVED_VALUE: TypedValue = { type: "moved", value: undefined };

/**
 * Cooperative scheduler for spawned tasks. Execution is generator
 * based: a task runs until it blocks (empty channel receive or join
 * of an unfinished task), then the next runnable task runs. Channels
 * are unbounded, so sends never block. If every remaining task is
 * blocked, the program is deadlocked (KRY5005) — the interpreter
 * reports this instead of hanging. Scheduling is deterministic but
 * otherwise unspecified; programs must not depend on interleaving.
 */
class Scheduler {
  private tasks: Task[] = [];
  private ready: Task[] = [];
  private nextId = 1;

  add(gen: Generator<YieldMsg, TypedValue>, line: number, column: number): Task {
    const t: Task = { id: this.nextId++, gen, done: false, result: VOID_VALUE, wait: null, line, column };
    this.tasks.push(t);
    this.ready.push(t);
    return t;
  }

  /** Drive all tasks (the main task must already be registered via add()). */
  run(): void {
    const blocked = new Set<Task>();
    const promote = (): void => {
      for (const t of [...blocked]) {
        const w = t.wait;
        if (w && ((w.kind === "recv" && w.chan.queue.length > 0) || (w.kind === "join" && w.target.done))) {
          blocked.delete(t);
          t.wait = null;
          this.ready.push(t);
        }
      }
    };
    while (this.ready.length > 0) {
      const t = this.ready.shift()!;
      const step = t.gen.next();
      if (step.done) {
        t.done = true;
        t.result = step.value;
        promote();
        continue;
      }
      const y = step.value;
      t.wait = y.op === "recv" ? { kind: "recv", chan: y.chan } : { kind: "join", target: y.task };
      blocked.add(t);
      promote();
    }
    const stuck = this.tasks.filter((t) => !t.done);
    if (stuck.length > 0) {
      const first = stuck[0];
      throw new KryptonError(
        `Deadlock detected: ${stuck.length} task(s) are blocked (on channel receive or join) and no task can make progress`,
        first.line, first.column, "KRY5005",
      );
    }
  }
}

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
    default:
      if (tv.type.startsWith("enum:")) return tv.value as string;
      return "void";
  }
}

function cloneValue(tv: TypedValue): TypedValue {
  const v = tv.value;
  if (tv.type.startsWith("arr:") && Array.isArray(v)) {
    return { type: tv.type, value: (v as TypedValue[]).map((e) => cloneValue(e)) };
  }
  if (v !== null && typeof v === "object" && (v as StructValue).kind === "struct") {
    const fields = new Map<string, TypedValue>();
    for (const [k, fv] of (v as StructValue).fields) fields.set(k, cloneValue(fv));
    return { type: tv.type, value: { kind: "struct", typeName: (v as StructValue).typeName, fields } };
  }
  return { type: tv.type, value: tv.value };
}

/**
 * Wrap a bigint into the signed 64-bit range (two's complement), so
 * interpreter i64 arithmetic matches native wrapping exactly.
 * (Division by zero and INT64_MIN / -1 still diverge: the
 * interpreter reports KRY5001 for ÷0 and wraps the overflow to
 * INT64_MIN, while native code traps/UBs — see LANGUAGE-SPEC §10.)
 */
function wrapI64(v: bigint): bigint {
  return BigInt.asIntN(64, v);
}

function sha256Hex(input: string): string {
  const crypto = require("node:crypto") as {
    createHash(algorithm: string): { update(data: string): { digest(encoding: string): string } };
  };
  return crypto.createHash("sha256").update(input).digest("hex");
}

function refinedBoundsOfString(s: string | undefined): [number, number] | null {
  if (!s) return null;
  const m = /^i64\[(-?\d+),\s*(-?\d+)\]$/.exec(s.trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

class Interpreter {
  private functions = new Map<string, FunctionDecl>();
  private enums = new Map<string, EnumDecl>();
  private structs = new Map<string, Program["structs"][number]>();
  private scopes: Map<string, TypedValue>[] = [];
  /** Declared refinement bounds per variable, keyed by scope identity
   *  (Stage 4): scope map -> variable name -> [lo, hi]. */
  private refinedByScope = new WeakMap<Map<string, TypedValue>, Map<string, [number, number]>>();
  /**
   * State shared between the main task and every spawned task: the
   * output sink and the scheduler. Scopes are per-task (each task runs
   * on its own Interpreter instance), so suspended tasks never see
   * each other's locals.
   */
  private readonly shared: { output: string[]; scheduler: Scheduler; drops: number };

  constructor(private readonly program: Program, shared?: { output: string[]; scheduler: Scheduler; drops: number }) {
    for (const fn of program.functions) this.functions.set(fn.name, fn);
    for (const e of program.enums) this.enums.set(e.name, e);
    for (const s of program.structs) this.structs.set(s.name, s);
    this.shared = shared ?? { output: [], scheduler: new Scheduler(), drops: 0 };
  }

  /** Number of heap values destroyed so far (deterministic destruction). */
  dropCount(): number {
    return this.shared.drops;
  }

  private *mainTask(): Generator<YieldMsg, TypedValue> {
    this.scopes = [new Map()];
    try {
      yield* this.execBlock(this.program.statements, false);
    } finally {
      // Program exit destroys the top-level scope's owned values.
      this.dropScopeValues(this.scopes[0]);
    }
    return VOID_VALUE;
  }

  run(): string[] {
    this.shared.scheduler.add(this.mainTask(), 1, 1);
    this.shared.scheduler.run();
    return this.shared.output;
  }

  runTests(): TestResult[] {
    const results: TestResult[] = [];
    for (const fn of this.program.functions) {
      if (!fn.name.startsWith("test_") || fn.params.length !== 0) continue;
      const interp = new Interpreter(this.program);
      try {
        const main = interp.shared.scheduler.add(interp.callFunction(fn.name, [], fn.line, fn.column), fn.line, fn.column);
        interp.shared.scheduler.run();
        const ret = main.result;
        if (ret.type === "bool" && ret.value !== true) {
          results.push({ name: fn.name, passed: false, error: "test returned false" });
        } else {
          results.push({ name: fn.name, passed: true });
        }
      } catch (e) {
        const message = e instanceof Error ? e.message.split("\n")[0] : String(e);
        results.push({ name: fn.name, passed: false, error: message });
      }
    }
    return results;
  }

  private lookup(name: string): TypedValue | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const v = this.scopes[i].get(name);
      if (v !== undefined) {
        if (v.type === "moved") {
          throw new KryptonError(`Use of moved value '${name}'`, 1, 1, "KRY4001");
        }
        return v;
      }
    }
    return undefined;
  }

  // ---- deterministic destruction (Stage 3) ----

  /** Runtime Copy test mirroring the checker's static one. */
  private isCopyRuntime(tv: TypedValue): boolean {
    const t = tv.type;
    if (t === "i64" || t === "f64" || t === "bool" || t.startsWith("enum:")) return true;
    if (t.startsWith("&mut")) return false;
    if (t.startsWith("&")) return true;
    if (t === "string" || t.startsWith("chan:") || t === "task") return false;
    if (Array.isArray(tv.value)) return (tv.value as TypedValue[]).every((e) => this.isCopyRuntime(e));
    const v = tv.value;
    if (v !== null && typeof v === "object" && (v as StructValue).kind === "struct") {
      return [...(v as StructValue).fields.values()].every((f) => this.isCopyRuntime(f));
    }
    return true;
  }

  /** Destroy one heap value: strings count once; structs/arrays recurse
   *  into their fields/elements. Copy leaves and references/handles own
   *  nothing and count zero. */
  private dropValue(tv: TypedValue): void {
    if (tv.type === "string") {
      this.shared.drops++;
      return;
    }
    const v = tv.value;
    if (Array.isArray(v)) {
      for (const e of v as TypedValue[]) this.dropValue(e);
      return;
    }
    if (v !== null && typeof v === "object" && (v as StructValue).kind === "struct") {
      for (const fv of (v as StructValue).fields.values()) this.dropValue(fv);
    }
  }

  /** Apply the checker's static branch merge after an executed
   *  if/while/match: variables moved on at least one falling-through
   *  path are consumed afterwards. Dynamically (Stage 6a): if the
   *  executed path moved the variable, its entry is already
   *  tombstoned and the new owner destroys the value; if it did
   *  not, the value is still owned here and must be destroyed
   *  exactly once at the merge (the checker forbids later use, so
   *  nothing can observe the earlier destruction). This mirrors
   *  the native backends' runtime drop flags. Only runs on normal
   *  completion; returns/errors unwind past it. */
  private applyMovedAfter(names: string[] | undefined): void {
    if (!names) return;
    for (const name of names) {
      const scope = this.scopeOf(name);
      const tv = scope.get(name);
      if (!tv || tv.type === "moved") continue; // moved here: new owner destroys it
      if (!tv.type.startsWith("&")) this.dropValue(tv); // still owned here: destroy now
      scope.set(name, MOVED_VALUE);
    }
  }

  /** Runtime refinement check (Stage 4): refined i64 values must stay
   *  within their declared bounds; violation is KRY5008 (native
   *  backends abort with the same semantics). */
  private checkRefined(tv: TypedValue, bounds: [number, number], line: number, column: number): void {
    if (tv.type !== "i64") return;
    const v = Number(tv.value as bigint);
    if (v < bounds[0] || v > bounds[1]) {
      throw new KryptonError(`Integer ${v} is outside the refined range i64[${bounds[0]},${bounds[1]}]`, line, column, "KRY5008");
    }
  }

  private recordRefined(scope: Map<string, TypedValue>, name: string, bounds: [number, number]): void {
    let m = this.refinedByScope.get(scope);
    if (!m) { m = new Map(); this.refinedByScope.set(scope, m); }
    m.set(name, bounds);
  }

  /** Declared refinement bounds for an assignment target place, if the
   *  place's declared type is refined (variable, struct field, or
   *  array element with a refined element type). */
  private boundsForTarget(target: Expr): [number, number] | null {
    if (target.kind === "variable") {
      const scope = this.scopeOf(target.name);
      return this.refinedByScope.get(scope)?.get(target.name) ?? null;
    }
    if (target.kind === "index") {
      let root: Expr = target;
      while (root.kind === "index" || root.kind === "field") root = root.object;
      if (root.kind !== "variable") return null;
      const rawRoot = this.lookup(root.name);
      if (!rawRoot) return null;
      const rootTv = this.deref(rawRoot);
      if (rootTv.type.startsWith("arr:")) {
        const elem = rootTv.type.slice(4, rootTv.type.lastIndexOf(":"));
        return refinedBoundsOfString(elem);
      }
      return null;
    }
    if (target.kind === "field") {
      const chain: string[] = [];
      let cur: Expr = target;
      while (cur.kind === "field") { chain.unshift(cur.name); cur = cur.object; }
      if (cur.kind !== "variable") return null;
      const rawCur = this.lookup(cur.name);
      if (!rawCur) return null;
      let tv = this.deref(rawCur);
      for (let i = 0; i < chain.length; i++) {
        if (tv.type !== "string" && !(tv.value && typeof tv.value === "object" && (tv.value as StructValue).kind === "struct")) return null;
        const sv = tv.value as StructValue;
        const decl = this.structs.get(sv.typeName);
        const fieldDecl = decl?.fields.find((f) => f.name === chain[i]);
        if (!fieldDecl) return null;
        if (i === chain.length - 1) return refinedBoundsOfString(fieldDecl.type.name);
        const next = sv.fields.get(chain[i]);
        if (!next) return null;
        tv = this.deref(next);
      }
      return null;
    }
    return null;
  }

  /** Mark a variable's slot consumed: its value now lives elsewhere. */
  private consumeVar(name: string): void {
    const scope = this.scopeOf(name);
    if (scope.has(name)) scope.set(name, MOVED_VALUE);
  }

  /** Consume `expr`'s variable if it is a plain variable of non-Copy
   *  type (the only shape the checker allows to move out of). */
  private consumeIfVariable(expr: Expr, v: TypedValue): void {
    if (expr.kind === "variable" && !this.isCopyRuntime(v)) this.consumeVar(expr.name);
  }

  /** Destroy every live value in a scope (reverse declaration order),
   *  tombstoning entries so repeated cleanup is a no-op. */
  private dropScopeValues(scope: Map<string, TypedValue>): void {
    const entries = [...scope.entries()].reverse();
    for (const [name, tv] of entries) {
      if (tv.type === "moved") continue;
      this.dropValue(tv);
      scope.set(name, MOVED_VALUE);
    }
  }

  private scopeOf(name: string): Map<string, TypedValue> {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].has(name)) return this.scopes[i];
    }
    return this.scopes[this.scopes.length - 1];
  }

  private deref(tv: TypedValue): TypedValue {
    const v = tv.value;
    if (v !== null && typeof v === "object" && (v as RefValue).kind === "ref") {
      const target = refGet(v as RefValue);
      if (target) return target;
    }
    return tv;
  }

  private isPlace(expr: Expr): boolean {
    return expr.kind === "variable" || expr.kind === "field" || (expr.kind === "unary" && expr.operator === "*")
      || (expr.kind === "index" && this.isPlace(expr.object));
  }

  private arrayBounds(arr: TypedValue[], idx: bigint, expr: Expr): number {
    if (idx < 0n || idx >= BigInt(arr.length)) {
      throw new KryptonError(`Array index ${idx} out of bounds for array of length ${arr.length}`, expr.line, expr.column, "KRY5006");
    }
    return Number(idx);
  }

  /** Unicode code points of a string (v0.5.1 string model). */
  private codePoints(s: string): string[] {
    return [...s];
  }

  private stringAt(s: string, idx: bigint, expr: Expr): string {
    const points = this.codePoints(s);
    if (idx < 0n || idx >= BigInt(points.length)) {
      throw new KryptonError(`String index ${idx} out of bounds for string of ${points.length} character(s)`, expr.line, expr.column, "KRY5007");
    }
    return points[Number(idx)];
  }

  private stringSlice(s: string, start: bigint, end: bigint, line: number, column: number): string {
    const points = this.codePoints(s);
    if (start < 0n || end < start || end > BigInt(points.length)) {
      throw new KryptonError(`String slice [${start}, ${end}) out of bounds for string of ${points.length} character(s)`, line, column, "KRY5007");
    }
    return points.slice(Number(start), Number(end)).join("");
  }

  private structFieldsOf(tv: TypedValue): Map<string, TypedValue> {
    const target = isReferenceType(tv.type) ? this.deref(tv) : tv;
    const v = target.value;
    if (v === null || typeof v !== "object" || (v as StructValue).kind !== "struct") {
      throw new KryptonError("Internal error: field access on a non-struct value at run time", 1, 1, "KRY5003");
    }
    return (v as StructValue).fields;
  }

  private *getPlace(expr: Expr): Generator<YieldMsg, TypedValue> {
    switch (expr.kind) {
      case "variable": {
        const v = this.lookup(expr.name);
        if (!v) throw new KryptonError(`Unknown variable '${expr.name}'`, expr.line, expr.column, "KRY3001");
        return v;
      }
      case "field": {
        if (this.isPlace(expr.object)) {
          const base = yield* this.getPlace(expr.object);
          const fields = this.structFieldsOf(base);
          return fields.get(expr.name) ?? { type: "void", value: undefined };
        }
        const obj = yield* this.eval(expr.object);
        return this.structFieldsOf(obj).get(expr.name) ?? { type: "void", value: undefined };
      }
      case "unary": {
        const operand = yield* this.eval(expr.operand);
        return this.deref(operand);
      }
      case "index": {
        const idx = (yield* this.eval(expr.index)).value as bigint;
        if (this.isPlace(expr.object)) {
          const base = yield* this.getPlace(expr.object);
          const arr = this.deref(base).value as TypedValue[];
          return arr[this.arrayBounds(arr, idx, expr)];
        }
        const obj = this.deref(yield* this.eval(expr.object));
        const arr = obj.value as TypedValue[];
        return arr[this.arrayBounds(arr, idx, expr)];
      }
      default:
        return yield* this.eval(expr);
    }
  }

  private *placeRef(expr: Expr): Generator<YieldMsg, RefValue> {
    switch (expr.kind) {
      case "variable":
        return { kind: "ref", container: this.scopeOf(expr.name), key: expr.name };
      case "field": {
        const base = yield* this.getPlace(expr.object);
        return { kind: "ref", container: this.structFieldsOf(base), key: expr.name };
      }
      case "index": {
        const idx = (yield* this.eval(expr.index)).value as bigint;
        const base = yield* this.getPlace(expr.object);
        const arr = this.deref(base).value as TypedValue[];
        return { kind: "ref", container: arr, key: this.arrayBounds(arr, idx, expr) };
      }
      case "unary": {
        const operand = yield* this.eval(expr.operand);
        const v = operand.value;
        if (v !== null && typeof v === "object" && (v as RefValue).kind === "ref") return v as RefValue;
        throw new KryptonError("Internal error: dereference of a non-reference at run time", expr.line, expr.column, "KRY5003");
      }
      default:
        throw new KryptonError("Internal error: invalid borrow target at run time", expr.line, expr.column, "KRY5003");
    }
  }

  private *setPlace(expr: Expr, tv: TypedValue): Generator<YieldMsg, void> {
    const stored = cloneValue(tv);
    switch (expr.kind) {
      case "variable":
        this.scopeOf(expr.name).set(expr.name, stored);
        return;
      case "field": {
        const base = yield* this.getPlace(expr.object);
        this.structFieldsOf(base).set(expr.name, stored);
        return;
      }
      case "index": {
        const idx = (yield* this.eval(expr.index)).value as bigint;
        const base = yield* this.getPlace(expr.object);
        const arr = this.deref(base).value as TypedValue[];
        arr[this.arrayBounds(arr, idx, expr)] = stored;
        return;
      }
      case "unary": {
        const operand = yield* this.eval(expr.operand);
        const v = operand.value;
        if (v !== null && typeof v === "object" && (v as RefValue).kind === "ref") {
          refSet(v as RefValue, stored);
          return;
        }
        throw new KryptonError("Internal error: dereference assignment through a non-reference", expr.line, expr.column, "KRY5003");
      }
      default:
        throw new KryptonError("Internal error: invalid assignment target at run time", expr.line, expr.column, "KRY5003");
    }
  }

  private *execBlock(stmts: Statement[], newScope: boolean): Generator<YieldMsg, void> {
    if (newScope) this.scopes.push(new Map());
    try {
      for (const stmt of stmts) yield* this.exec(stmt);
    } finally {
      // Scope exit destroys the scope's owned values on every path:
      // normal completion, early return (ReturnSignal), and errors.
      if (newScope) {
        this.dropScopeValues(this.scopes[this.scopes.length - 1]);
        this.scopes.pop();
      }
    }
  }

  private *exec(stmt: Statement): Generator<YieldMsg, void> {
    switch (stmt.kind) {
      case "declaration": {
        const v = yield* this.eval(stmt.value);
        // Initializing from a non-Copy variable moves it (consumed
        // before binding, so `let x = x` moves an outer x correctly).
        this.consumeIfVariable(stmt.value, v);
        const bounds = refinedBoundsOfString(stmt.declaredType?.name);
        if (bounds) {
          this.checkRefined(v, bounds, stmt.line, stmt.column);
          this.recordRefined(this.scopes[this.scopes.length - 1], stmt.name, bounds);
        }
        this.scopes[this.scopes.length - 1].set(stmt.name, cloneValue(v));
        return;
      }
      case "say": {
        this.shared.output.push(formatValue(yield* this.eval(stmt.value)));
        return;
      }
      case "assignment": {
        if (stmt.operator === "=") {
          const value = yield* this.eval(stmt.value);
          const ref = yield* this.placeRef(stmt.target);
          // Self-assignment of a whole variable (`x = x`) is a no-op:
          // the value already occupies the slot and keeps its owner.
          const selfAssign =
            stmt.target.kind === "variable" && stmt.value.kind === "variable" && stmt.target.name === stmt.value.name;
          if (!selfAssign) {
            // RHS evaluated first (it may borrow the target); then the
            // overwritten value is destroyed before the store.
            this.consumeIfVariable(stmt.value, value);
            const old = refGet(ref);
            if (old) this.dropValue(old);
          }
          const bounds = this.boundsForTarget(stmt.target);
          if (bounds) this.checkRefined(value, bounds, stmt.line, stmt.column);
          refSet(ref, cloneValue(value));
        } else {
          const current = yield* this.getPlace(stmt.target);
          const rhs = yield* this.eval(stmt.value);
          const op = stmt.operator[0];
          const rhsValue = this.deref(rhs);
          const result = op === "+" && current.type === "string" && rhsValue.type === "string"
            ? { type: "string", value: (current.value as string) + (rhsValue.value as string) }
            : this.arithmetic(op as "+" | "-" | "*" | "/" | "%", current, rhs, stmt.line, stmt.column);
          // The replaced value (e.g. a string buffer) is destroyed
          // after the new value has been computed from it.
          this.dropValue(current);
          const bounds = this.boundsForTarget(stmt.target);
          if (bounds) this.checkRefined(result, bounds, stmt.line, stmt.column);
          yield* this.setPlace(stmt.target, result);
        }
        return;
      }
      case "expression": {
        yield* this.eval(stmt.value);
        return;
      }
      case "if": {
        if ((yield* this.eval(stmt.condition)).value === true) yield* this.execBlock(stmt.thenBranch, true);
        else if (stmt.elseBranch) yield* this.execBlock(stmt.elseBranch, true);
        this.applyMovedAfter(stmt.movedAfter);
        return;
      }
      case "while": {
        while ((yield* this.eval(stmt.condition)).value === true) yield* this.execBlock(stmt.body, true);
        this.applyMovedAfter(stmt.movedAfter);
        return;
      }
      case "match": {
        const subject = yield* this.eval(stmt.subject);
        for (const arm of stmt.arms) {
          if (arm.pattern === null || arm.pattern.variant === subject.value) {
            yield* this.execBlock(arm.body, true);
            break;
          }
        }
        this.applyMovedAfter(stmt.movedAfter);
        return;
      }
      case "return": {
        if (!stmt.value) throw new ReturnSignal({ type: "void", value: undefined });
        const v = yield* this.eval(stmt.value);
        // Returning a non-Copy variable transfers ownership to the caller.
        this.consumeIfVariable(stmt.value, v);
        throw new ReturnSignal(v);
      }
      case "block": {
        yield* this.execBlock(stmt.statements, true);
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
      case "+": return { type: "i64", value: wrapI64(a + b) };
      case "-": return { type: "i64", value: wrapI64(a - b) };
      case "*": return { type: "i64", value: wrapI64(a * b) };
      case "/": return { type: "i64", value: wrapI64(a / b) };
      default: return { type: "i64", value: wrapI64(a % b) };
    }
  }

  private *eval(expr: Expr): Generator<YieldMsg, TypedValue> {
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
      case "field": return yield* this.evalField(expr);
      case "reference": {
        const pointee = yield* this.getPlace(expr.operand);
        const ref = yield* this.placeRef(expr.operand);
        return {
          type: `${expr.mutable ? "&mut " : "&"}${pointee.type}`,
          value: ref,
        };
      }
      case "structLiteral": {
        const fields = new Map<string, TypedValue>();
        const decl = this.structs.get(expr.typeName);
        for (const f of expr.fields) {
          const v = yield* this.eval(f.value);
          this.consumeIfVariable(f.value, v);
          const bounds = refinedBoundsOfString(decl?.fields.find((df) => df.name === f.name)?.type.name);
          if (bounds) this.checkRefined(v, bounds, f.line, f.column);
          fields.set(f.name, cloneValue(v));
        }
        return { type: `struct:${expr.typeName}`, value: { kind: "struct", typeName: expr.typeName, fields } };
      }
      case "index": {
        const idx = (yield* this.eval(expr.index)).value as bigint;
        const obj = this.deref(yield* this.eval(expr.object));
        if (obj.type === "string") {
          return { type: "string", value: this.stringAt(obj.value as string, idx, expr) };
        }
        const arr = obj.value as TypedValue[];
        return cloneValue(arr[this.arrayBounds(arr, idx, expr)]);
      }
      case "arrayLiteral": {
        const elements: TypedValue[] = [];
        for (const el of expr.elements) {
          const v = yield* this.eval(el);
          this.consumeIfVariable(el, v);
          elements.push(cloneValue(v));
        }
        return { type: `arr:${elements[0].type}:${elements.length}`, value: elements };
      }
      case "unary": return yield* this.evalUnary(expr);
      case "binary": return yield* this.evalBinary(expr);
      case "call": return yield* this.evalCall(expr);
      case "spawn": return yield* this.evalSpawn(expr);
      case "chanCreate": return { type: `chan:${expr.elem}`, value: { queue: [] } satisfies ChanState };
      case "methodCall":
        // Unreachable: the checker desugars method calls to plain calls.
        throw new Error("internal error: methodCall reached the interpreter without checker desugaring");
    }
  }

  private *evalSpawn(expr: Extract<Expr, { kind: "spawn" }>): Generator<YieldMsg, TypedValue> {
    const args: TypedValue[] = [];
    for (const a of expr.args) {
      const v = yield* this.eval(a);
      args.push(v);
      this.consumeIfVariable(a, v); // spawn arguments transfer ownership
    }
    const child = new Interpreter(this.program, this.shared);
    const task = this.shared.scheduler.add(child.callFunction(expr.name, args, expr.line, expr.column), expr.line, expr.column);
    return { type: "task", value: task };
  }

  private *evalField(expr: Extract<Expr, { kind: "field" }>): Generator<YieldMsg, TypedValue> {
    if (expr.object.kind === "variable" && this.enums.has(expr.object.name) && !this.lookup(expr.object.name)) {
      return { type: `enum:${expr.object.name}`, value: expr.name };
    }
    if (this.isPlace(expr.object)) return yield* this.getPlace(expr);
    const obj = yield* this.eval(expr.object);
    const fields = this.structFieldsOf(obj);
    const v = fields.get(expr.name);
    if (!v) throw new KryptonError(`Struct has no field '${expr.name}'`, expr.line, expr.column, "KRY3022");
    return v;
  }

  private *evalUnary(expr: Extract<Expr, { kind: "unary" }>): Generator<YieldMsg, TypedValue> {
    if (expr.operator === "*") {
      return this.deref(yield* this.eval(expr.operand));
    }
    const v = yield* this.eval(expr.operand);
    if (expr.operator === "!") return { type: "bool", value: v.value !== true };
    return v.type === "i64"
      ? { type: "i64", value: wrapI64(-(v.value as bigint)) }
      : { type: "f64", value: -(v.value as number) };
  }

  private *evalBinary(expr: Extract<Expr, { kind: "binary" }>): Generator<YieldMsg, TypedValue> {
    const op = expr.operator;
    if (op === "&&") {
      const l = yield* this.eval(expr.left);
      if (l.value !== true) return { type: "bool", value: false };
      return { type: "bool", value: (yield* this.eval(expr.right)).value === true };
    }
    if (op === "||") {
      const l = yield* this.eval(expr.left);
      if (l.value === true) return { type: "bool", value: true };
      return { type: "bool", value: (yield* this.eval(expr.right)).value === true };
    }
    const l = yield* this.eval(expr.left);
    const r = yield* this.eval(expr.right);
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
    if (op === "+" && this.deref(l).type === "string" && this.deref(r).type === "string") {
      return { type: "string", value: (this.deref(l).value as string) + (this.deref(r).value as string) };
    }
    return this.arithmetic(op as "+" | "-" | "*" | "/" | "%", l, r, expr.line, expr.column);
  }

  /** Whether argument `i` of `callee` transfers ownership (mirrors the
   *  checker): user functions own their by-value arguments; `send`
   *  owns the sent value; `join`/`drop` consume their argument; every
   *  other built-in borrows its arguments. */
  private argTransfers(callee: string, i: number): boolean {
    switch (callee) {
      case "drop": return i === 0;
      case "send": return i === 1;
      case "join": return i === 0;
      case "unwrapOr": return true; // consumes the Option/Result and the fallback
      case "len": case "chars": case "slice": case "sha256":
      case "abs": case "min": case "max": case "i64": case "f64":
      case "recv": case "dup":
      case "isSome": case "isNone": case "isOk": case "isErr":
        return false;
      default:
        return true;
    }
  }

  private *evalCall(expr: Extract<Expr, { kind: "call" }>): Generator<YieldMsg, TypedValue> {
    const args: TypedValue[] = [];
    for (let i = 0; i < expr.args.length; i++) {
      const v = yield* this.eval(expr.args[i]);
      args.push(v);
      if (this.argTransfers(expr.callee, i)) this.consumeIfVariable(expr.args[i], v);
    }
    const builtin = yield* this.evalBuiltin(expr.callee, args, expr.line, expr.column);
    if (builtin) return builtin;
    if (!this.functions.has(expr.callee)) {
      throw new KryptonError(`Unknown function '${expr.callee}'`, expr.line, expr.column, "KRY3006");
    }
    return yield* this.callFunction(expr.callee, args, expr.line, expr.column);
  }

  private *callFunction(name: string, args: TypedValue[], line: number, column: number): Generator<YieldMsg, TypedValue> {
    const fn = this.functions.get(name);
    if (!fn) throw new KryptonError(`Unknown function '${name}'`, line, column, "KRY3006");
    const frame = new Map<string, TypedValue>();
    for (let i = 0; i < fn.params.length; i++) {
      const bounds = refinedBoundsOfString(fn.params[i].type.name);
      if (bounds) this.checkRefined(args[i], bounds, line, column);
      frame.set(fn.params[i].name, cloneValue(args[i]));
      if (bounds) this.recordRefined(frame, fn.params[i].name, bounds);
    }
    this.scopes.push(frame);
    try {
      yield* this.execBlock(fn.body, false);
    } catch (e) {
      if (e instanceof ReturnSignal) {
        const bounds = refinedBoundsOfString(fn.returnType.name);
        if (bounds) this.checkRefined(e.value, bounds, fn.line, fn.column);
        return e.value;
      }
      throw e;
    } finally {
      // Frame destruction on every exit path (normal, early return,
      // error). A returned variable was consumed at the return site,
      // so it is not destroyed here — ownership passed to the caller.
      this.dropScopeValues(frame);
      this.scopes.pop();
    }
    if (fn.returnType.name === "void") return { type: "void", value: undefined };
    throw new KryptonError(`Function '${name}' finished without returning a value`, fn.line, fn.column, "KRY5003");
  }

  private *evalBuiltin(name: string, args: TypedValue[], line: number, column: number): Generator<YieldMsg, TypedValue | undefined> {
    switch (name) {
      case "len": {
        const arg = this.deref(args[0]);
        if (arg.type.startsWith("arr:")) {
          return { type: "i64", value: BigInt((arg.value as TypedValue[]).length) };
        }
        const s = arg.value as string;
        return { type: "i64", value: BigInt(encoder.encode(s).length) };
      }
      case "sha256": {
        const s = this.deref(args[0]).value as string;
        return { type: "string", value: sha256Hex(s) };
      }
      case "chars": {
        const s = this.deref(args[0]).value as string;
        return { type: "i64", value: BigInt(this.codePoints(s).length) };
      }
      case "slice": {
        const s = this.deref(args[0]).value as string;
        const a = args[1].value as bigint;
        const b = args.length === 3 ? (args[2].value as bigint) : BigInt(this.codePoints(s).length);
        return { type: "string", value: this.stringSlice(s, a, b, line, column) };
      }
      case "abs":
        return args[0].type === "i64"
          ? { type: "i64", value: wrapI64((args[0].value as bigint) < 0n ? -(args[0].value as bigint) : args[0].value as bigint) }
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
        return { type: "i64", value: wrapI64(BigInt(Math.trunc(v))) };
      }
      case "f64":
        return args[0].type === "f64" ? args[0] : { type: "f64", value: Number(args[0].value as bigint) };
      case "send": {
        const ch = args[0].value as ChanState;
        ch.queue.push(cloneValue(args[1]));
        return VOID_VALUE;
      }
      case "recv": {
        const ch = args[0].value as ChanState;
        while (ch.queue.length === 0) yield { op: "recv", chan: ch };
        return ch.queue.shift()!;
      }
      case "join": {
        const t = args[0].value as Task;
        while (!t.done) yield { op: "join", task: t };
        return VOID_VALUE;
      }
      case "dup":
        // Channel handles are shared references; duplicating returns
        // another handle to the same queue.
        return args[0];
      case "drop":
        // Deterministic destruction: the argument was consumed by the
        // caller-side transfer rule in evalCall; destroy it now.
        this.dropValue(args[0]);
        return VOID_VALUE;
      case "isSome": case "isNone": case "isOk": case "isErr": {
        const arg = this.deref(args[0]);
        const sv = arg.value as StructValue;
        const tag = sv?.fields?.get("tag");
        const isOne = tag !== undefined && Number(tag.value as bigint) === 1;
        const present = name === "isSome" || name === "isOk" ? isOne : !isOne;
        return { type: "bool", value: present };
      }
      case "unwrapOr": {
        const arg = this.deref(args[0]);
        const sv = arg.value as StructValue;
        const tag = sv.fields.get("tag");
        const present = tag !== undefined && Number(tag.value as bigint) === 1;
        if (!present) return args[1];
        const payload = sv.fields.get("value") ?? sv.fields.get("ok");
        return payload ?? args[1];
      }
      default:
        return undefined;
    }
  }
}

function toNumber(tv: TypedValue): number {
  return tv.type === "i64" ? Number(tv.value as bigint) : (tv.value as number);
}

export function interpret(program: Program, options?: CheckOptions): string[] {
  try {
    checkProgram(program, options);
    return new Interpreter(program).run();
  } catch (e) {
    if (e instanceof RangeError) throw new KryptonError("Recursion limit exceeded in the interpreter", 1, 1, "KRY5002");
    throw e;
  }
}

export interface InterpretStats {
  output: string[];
  /** Heap values destroyed by deterministic destruction (Stage 3):
   *  one per string destroyed, recursing into structs/arrays. */
  drops: number;
}

/** Like `interpret`, but also reports how many heap values were
 *  destroyed — the observable evidence of exactly-once destruction. */
export function interpretWithStats(program: Program, options?: CheckOptions): InterpretStats {
  try {
    checkProgram(program, options);
    const interp = new Interpreter(program);
    const output = interp.run();
    return { output, drops: interp.dropCount() };
  } catch (e) {
    if (e instanceof RangeError) throw new KryptonError("Recursion limit exceeded in the interpreter", 1, 1, "KRY5002");
    throw e;
  }
}

export function runTests(program: Program, options?: CheckOptions): TestResult[] {
  try {
    checkProgram(program, options);
    return new Interpreter(program).runTests();
  } catch (e) {
    if (e instanceof RangeError) throw new KryptonError("Recursion limit exceeded in the interpreter", 1, 1, "KRY5002");
    throw e;
  }
}
