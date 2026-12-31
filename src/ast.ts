/**
 * Krypton abstract syntax tree (v0.2).
 *
 * Every node carries the source location of its first token so that
 * semantic and ownership diagnostics can point at the real site instead
 * of a placeholder 1:1. `number` is retained as a legacy type name: in a
 * `let` annotation it accepts either concrete numeric type, while newer
 * code should use the concrete `i64` / `f64` types.
 */
export type TypeName = "i64" | "f64" | "number" | "string" | "bool" | "void";

/** Concrete type after `number` flexibility has been resolved. */
export type ResolvedType = Exclude<TypeName, "number">;

export interface TypeRef {
  name: TypeName;
  line: number;
  column: number;
}

export type BinaryOperator =
  | "+" | "-" | "*" | "/" | "%"
  | "==" | "!=" | "<" | "<=" | ">" | ">="
  | "&&" | "||";

export type UnaryOperator = "-" | "!";

export type Expr =
  | { kind: "number"; value: number; raw: string; isFloat: boolean; line: number; column: number }
  | { kind: "string"; value: string; line: number; column: number }
  | { kind: "bool"; value: boolean; line: number; column: number }
  | { kind: "variable"; name: string; line: number; column: number }
  | { kind: "unary"; operator: UnaryOperator; operand: Expr; line: number; column: number }
  | { kind: "binary"; operator: BinaryOperator; left: Expr; right: Expr; line: number; column: number }
  | { kind: "call"; callee: string; args: Expr[]; line: number; column: number };

export type AssignmentOperator = "=" | "+=" | "-=" | "*=" | "/=" | "%=";

export type Statement =
  | { kind: "declaration"; name: string; declaredType?: TypeRef; mutable: boolean; value: Expr; line: number; column: number }
  | { kind: "say"; value: Expr; line: number; column: number }
  | { kind: "assignment"; name: string; operator: AssignmentOperator; value: Expr; line: number; column: number }
  | { kind: "expression"; value: Expr; line: number; column: number }
  | { kind: "if"; condition: Expr; thenBranch: Statement[]; elseBranch?: Statement[]; line: number; column: number }
  | { kind: "while"; condition: Expr; body: Statement[]; line: number; column: number }
  | { kind: "return"; value?: Expr; line: number; column: number }
  | { kind: "block"; statements: Statement[]; line: number; column: number };

export interface Parameter {
  name: string;
  type: TypeRef;
  line: number;
  column: number;
}

export interface FunctionDecl {
  name: string;
  params: Parameter[];
  returnType: TypeRef;
  body: Statement[];
  line: number;
  column: number;
}

export interface Program {
  functions: FunctionDecl[];
  statements: Statement[];
}

/** Location fields shared by expression nodes, for diagnostics. */
export function exprLoc(expr: Expr): { line: number; column: number } {
  return { line: expr.line, column: expr.column };
}
