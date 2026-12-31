import { BinaryOperator, Expr, Program, Statement } from "./ast";

/**
 * Deterministic formatter for the v0.2 grammar. The output is produced
 * from the AST (not by rewriting token text), so string contents and
 * comments are not mangled by spacing rules; comments are not retained
 * by the lexer and therefore are dropped by formatting.
 */
const PRECEDENCE: Record<BinaryOperator, number> = {
  "||": 1, "&&": 2, "==": 3, "!=": 3, "<": 4, "<=": 4, ">": 4, ">=": 4,
  "+": 5, "-": 5, "*": 6, "/": 6, "%": 6,
};

function quote(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case "\n": out += "\\n"; break;
      case "\t": out += "\\t"; break;
      case "\r": out += "\\r"; break;
      case "\0": out += "\\0"; break;
      case '"': out += '\\"'; break;
      case "\\": out += "\\\\"; break;
      default: out += ch;
    }
  }
  return out + '"';
}

function exprText(expr: Expr, parentPrecedence = 0): string {
  switch (expr.kind) {
    case "number": return expr.raw;
    case "string": return quote(expr.value);
    case "bool": return expr.value ? "true" : "false";
    case "variable": return expr.name;
    case "call": return `${expr.callee}(${expr.args.map((a) => exprText(a)).join(", ")})`;
    case "unary": {
      const inner = exprText(expr.operand, 7);
      const text = expr.operator === "-" ? `-${inner}` : `!${inner}`;
      return 7 < parentPrecedence ? `(${text})` : text;
    }
    case "binary": {
      const prec = PRECEDENCE[expr.operator];
      const text = `${exprText(expr.left, prec)} ${expr.operator} ${exprText(expr.right, prec + 1)}`;
      return prec < parentPrecedence ? `(${text})` : text;
    }
  }
}

function stmtText(stmt: Statement, indent: number, lines: string[]): void {
  const pad = "  ".repeat(indent);
  switch (stmt.kind) {
    case "declaration": {
      const ann = stmt.declaredType ? `: ${stmt.declaredType.name}` : "";
      lines.push(`${pad}${stmt.mutable ? "let" : "const"} ${stmt.name}${ann} = ${exprText(stmt.value)};`);
      return;
    }
    case "say":
      lines.push(`${pad}say ${exprText(stmt.value)};`);
      return;
    case "assignment":
      lines.push(`${pad}${stmt.name} ${stmt.operator} ${exprText(stmt.value)};`);
      return;
    case "expression":
      lines.push(`${pad}${exprText(stmt.value)};`);
      return;
    case "return":
      lines.push(stmt.value ? `${pad}return ${exprText(stmt.value)};` : `${pad}return;`);
      return;
    case "block": {
      lines.push(`${pad}{`);
      for (const s of stmt.statements) stmtText(s, indent + 1, lines);
      lines.push(`${pad}}`);
      return;
    }
    case "if": {
      lines.push(`${pad}if ${exprText(stmt.condition)} {`);
      for (const s of stmt.thenBranch) stmtText(s, indent + 1, lines);
      if (stmt.elseBranch) {
        lines.push(`${pad}} else {`);
        for (const s of stmt.elseBranch) stmtText(s, indent + 1, lines);
      }
      lines.push(`${pad}}`);
      return;
    }
    case "while": {
      lines.push(`${pad}while ${exprText(stmt.condition)} {`);
      for (const s of stmt.body) stmtText(s, indent + 1, lines);
      lines.push(`${pad}}`);
      return;
    }
  }
}

export function formatProgram(program: Program): string {
  const lines: string[] = [];
  program.functions.forEach((fn, index) => {
    if (index > 0) lines.push("");
    const params = fn.params.map((p) => `${p.name}: ${p.type.name}`).join(", ");
    const ret = fn.returnType.name === "void" ? "" : ` -> ${fn.returnType.name}`;
    lines.push(`fn ${fn.name}(${params})${ret} {`);
    for (const s of fn.body) stmtText(s, 1, lines);
    lines.push("}");
  });
  if (program.functions.length > 0 && program.statements.length > 0) lines.push("");
  for (const s of program.statements) stmtText(s, 0, lines);
  return lines.join("\n") + "\n";
}
