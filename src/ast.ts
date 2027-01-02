/**
 * Krypton abstract syntax tree (v0.3).
 *
 * v0.3 adds structs, unit enums with `match`, file imports, field
 * access, and borrowing (`&x`, `&mut x`, `*r`). Type references keep
 * their written form in `TypeRef.name` (e.g. `"&mut i64"`); the
 * checker resolves them to internal type strings (see semantic.ts):
 * primitives as-is, `struct:Point` / `enum:Dir` for named types, and
 * `&`/`&mut ` prefixes for references.
 */
export type TypeName = "i64" | "f64" | "number" | "string" | "bool" | "void" | string;

/** Internal resolved type: a string such as "i64", "struct:Point", "&mut string". */
export type ResolvedType = string;

export interface TypeRef {
  /** Written form: "i64", "number", "&Point", "&mut string", ... */
  name: string;
  line: number;
  column: number;
}

export type BinaryOperator =
  | "+" | "-" | "*" | "/" | "%"
  | "==" | "!=" | "<" | "<=" | ">" | ">="
  | "&&" | "||";

export type UnaryOperator = "-" | "!" | "*";

export type Expr =
  | { kind: "number"; value: number; raw: string; isFloat: boolean; line: number; column: number }
  | { kind: "string"; value: string; line: number; column: number }
  | { kind: "bool"; value: boolean; line: number; column: number }
  | { kind: "variable"; name: string; line: number; column: number }
  | { kind: "unary"; operator: UnaryOperator; operand: Expr; line: number; column: number }
  | { kind: "reference"; mutable: boolean; operand: Expr; line: number; column: number }
  | { kind: "field"; object: Expr; name: string; line: number; column: number }
  | { kind: "structLiteral"; typeName: string; fields: { name: string; value: Expr; line: number; column: number }[]; typeArgs?: ResolvedType[]; line: number; column: number }
  | { kind: "binary"; operator: BinaryOperator; left: Expr; right: Expr; line: number; column: number }
  | { kind: "call"; callee: string; args: Expr[]; typeArgs?: ResolvedType[]; line: number; column: number }
  | { kind: "methodCall"; receiver: Expr; name: string; args: Expr[]; line: number; column: number }
  | { kind: "index"; object: Expr; index: Expr; line: number; column: number }
  | { kind: "arrayLiteral"; elements: Expr[]; line: number; column: number }
  | { kind: "spawn"; name: string; args: Expr[]; typeArgs?: ResolvedType[]; line: number; column: number }
  | { kind: "chanCreate"; elem: string; line: number; column: number };

export type AssignmentOperator = "=" | "+=" | "-=" | "*=" | "/=" | "%=";

export interface MatchArm {
  /** null means the wildcard pattern `_`. */
  pattern: { enumName: string; variant: string } | null;
  body: Statement[];
  line: number;
  column: number;
}

export type Statement =
  | { kind: "declaration"; name: string; declaredType?: TypeRef; mutable: boolean; value: Expr; line: number; column: number }
  | { kind: "say"; value: Expr; line: number; column: number }
  | { kind: "assignment"; target: Expr; operator: AssignmentOperator; value: Expr; line: number; column: number }
  | { kind: "expression"; value: Expr; line: number; column: number }
  | { kind: "if"; condition: Expr; thenBranch: Statement[]; elseBranch?: Statement[]; movedAfter?: string[]; line: number; column: number }
  | { kind: "while"; condition: Expr; body: Statement[]; movedAfter?: string[]; line: number; column: number }
  | { kind: "return"; value?: Expr; line: number; column: number }
  | { kind: "match"; subject: Expr; arms: MatchArm[]; movedAfter?: string[]; line: number; column: number }
  | { kind: "block"; statements: Statement[]; line: number; column: number };

export interface Parameter {
  name: string;
  type: TypeRef;
  line: number;
  column: number;
}

export interface CapabilityNeed {
  name: string;
  line: number;
  column: number;
}

export interface FunctionDecl {
  name: string;
  /** Generic type parameters (`fn id<T>(x: T) -> T`), Stage 4. */
  typeParams?: { name: string; line: number; column: number }[];
  params: Parameter[];
  returnType: TypeRef;
  /** Declared capabilities (`needs { io, hash }`); undefined = no clause
   *  (legacy, unchecked), present (possibly empty) = enforced. */
  needs?: CapabilityNeed[];
  body: Statement[];
  line: number;
  column: number;
}

export interface StructField {
  name: string;
  type: TypeRef;
  line: number;
  column: number;
}

export interface StructDecl {
  name: string;
  /** Generic type parameters (`struct Pair<T> { ... }`), Stage 4. */
  typeParams?: { name: string; line: number; column: number }[];
  fields: StructField[];
  line: number;
  column: number;
}

export interface EnumDecl {
  name: string;
  variants: { name: string; line: number; column: number }[];
  line: number;
  column: number;
}

export interface ImportDecl {
  path: string;
  line: number;
  column: number;
}

/** How a method receives its object (Stage 6b): by value (`self`),
 *  shared borrow (`&self`), mutable borrow (`&mut self`), or not at
 *  all (associated function, called as `TypeName.method(...)`). */
export type ReceiverKind = "value" | "shared" | "mut" | "assoc";

/** A method declared inside an `impl` block. The receiver is kept
 *  separate from `params`; the checker synthesises the real first
 *  parameter (`self`) when registering the method. */
export interface MethodDecl {
  name: string;
  receiver: ReceiverKind;
  typeParams?: { name: string; line: number; column: number }[];
  params: Parameter[];
  returnType: TypeRef;
  needs?: CapabilityNeed[];
  body: Statement[];
  line: number;
  column: number;
}

/** `impl TypeName<T> { ... }` — methods for a struct or enum. */
export interface ImplDecl {
  typeName: string;
  typeParams?: { name: string; line: number; column: number }[];
  methods: MethodDecl[];
  line: number;
  column: number;
}

export interface Program {
  functions: FunctionDecl[];
  structs: StructDecl[];
  enums: EnumDecl[];
  /** `impl` blocks (Stage 6b); optional for hand-built programs. */
  impls?: ImplDecl[];
  imports: ImportDecl[];
  statements: Statement[];
}

/** Location fields shared by expression nodes, for diagnostics. */
export function exprLoc(expr: Expr): { line: number; column: number } {
  return { line: expr.line, column: expr.column };
}
