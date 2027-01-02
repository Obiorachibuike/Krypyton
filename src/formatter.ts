import { BinaryOperator, Expr, Program, Statement } from "./ast";

/**
 * Deterministic formatter for the v0.3 grammar. Produced from the AST
 * (not token text), so string contents are not mangled; comments are
 * dropped because the lexer does not retain them.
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
    case "call": return `${expr.callee}${expr.typeArgs?.length ? `<${expr.typeArgs.join(", ")}>` : ""}(${expr.args.map((a) => exprText(a)).join(", ")})`;
    case "methodCall": return `${exprText(expr.receiver, 8)}.${expr.name}(${expr.args.map((a) => exprText(a)).join(", ")})`;
    case "spawn": return `spawn ${expr.name}${expr.typeArgs?.length ? `<${expr.typeArgs.join(", ")}>` : ""}(${expr.args.map((a) => exprText(a)).join(", ")})`;
    case "chanCreate": return `chan<${expr.elem}>()`;
    case "field": return `${exprText(expr.object, 8)}.${expr.name}`;
    case "index": return `${exprText(expr.object, 8)}[${exprText(expr.index)}]`;
    case "arrayLiteral": return `[${expr.elements.map((e) => exprText(e)).join(", ")}]`;
    case "structLiteral":
      return `${expr.typeName} { ${expr.fields.map((f) => `${f.name}: ${exprText(f.value)}`).join(", ")} }`;
    case "reference": {
      const inner = exprText(expr.operand, 7);
      const text = expr.mutable ? `&mut ${inner}` : `&${inner}`;
      return 7 < parentPrecedence ? `(${text})` : text;
    }
    case "unary": {
      const inner = exprText(expr.operand, 7);
      const text = expr.operator === "!" ? `!${inner}` : expr.operator === "-" ? `-${inner}` : `*${inner}`;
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
      lines.push(`${pad}${exprText(stmt.target)} ${stmt.operator} ${exprText(stmt.value)};`);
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
    case "match": {
      lines.push(`${pad}match ${exprText(stmt.subject)} {`);
      for (const arm of stmt.arms) {
        const pat = arm.pattern ? `${arm.pattern.enumName}.${arm.pattern.variant}` : "_";
        lines.push(`${pad}  ${pat} => {`);
        for (const s of arm.body) stmtText(s, indent + 2, lines);
        lines.push(`${pad}  }`);
      }
      lines.push(`${pad}}`);
      return;
    }
  }
}

export function formatProgram(program: Program): string {
  const lines: string[] = [];
  const impls = program.impls ?? [];
  for (const imp of program.imports) lines.push(`import ${quote(imp.path)};`);
  if (program.imports.length && (program.structs.length || program.enums.length || program.functions.length || program.statements.length)) {
    lines.push("");
  }
  program.structs.forEach((s, i) => {
    if (i > 0) lines.push("");
    const fields = s.fields.map((f) => `${f.name}: ${f.type.name}`).join(", ");
    const tps = s.typeParams?.length ? `<${s.typeParams.map((p) => p.name).join(", ")}>` : "";
    lines.push(`struct ${s.name}${tps} { ${fields} }`);
  });
  if (program.structs.length && (program.enums.length || program.functions.length)) lines.push("");
  program.enums.forEach((e, i) => {
    if (i > 0) lines.push("");
    lines.push(`enum ${e.name} { ${e.variants.map((v) => v.name).join(", ")} }`);
  });
  if (program.enums.length && (impls.length || program.functions.length)) lines.push("");
  impls.forEach((im, i) => {
    if (i > 0) lines.push("");
    const tps = im.typeParams?.length ? `<${im.typeParams.map((p) => p.name).join(", ")}>` : "";
    lines.push(`impl ${im.typeName}${tps} {`);
    for (const m of im.methods) {
      const recv = m.receiver === "value" ? "self" : m.receiver === "shared" ? "&self" : m.receiver === "mut" ? "&mut self" : "";
      const ps = m.params.map((p) => `${p.name}: ${p.type.name}`).join(", ");
      const allParams = recv ? (ps ? `${recv}, ${ps}` : recv) : ps;
      const ret = m.returnType.name === "void" ? "" : ` -> ${m.returnType.name}`;
      const mtps = m.typeParams?.length ? `<${m.typeParams.map((p) => p.name).join(", ")}>` : "";
      const needs = m.needs !== undefined
        ? (m.needs.length ? ` needs { ${m.needs.map((n) => n.name).join(", ")} }` : ` needs { }`)
        : "";
      lines.push(`  fn ${m.name}${mtps}(${allParams})${ret}${needs} {`);
      for (const s of m.body) stmtText(s, 2, lines);
      lines.push("  }");
    }
    lines.push("}");
  });
  if (impls.length && program.functions.length) lines.push("");
  program.functions.forEach((fn, index) => {
    if (index > 0) lines.push("");
    const params = fn.params.map((p) => `${p.name}: ${p.type.name}`).join(", ");
    const ret = fn.returnType.name === "void" ? "" : ` -> ${fn.returnType.name}`;
    const tps = fn.typeParams?.length ? `<${fn.typeParams.map((p) => p.name).join(", ")}>` : "";
    const needs = fn.needs !== undefined
      ? (fn.needs.length ? ` needs { ${fn.needs.map((n) => n.name).join(", ")} }` : ` needs { }`)
      : "";
    lines.push(`fn ${fn.name}${tps}(${params})${ret}${needs} {`);
    for (const s of fn.body) stmtText(s, 1, lines);
    lines.push("}");
  });
  if (program.functions.length > 0 && program.statements.length > 0) lines.push("");
  for (const s of program.statements) stmtText(s, 0, lines);
  return lines.join("\n") + "\n";
}
