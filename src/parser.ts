import {
  AssignmentOperator, BinaryOperator, Expr, FunctionDecl, Parameter,
  Program, Statement, TypeName, TypeRef,
} from "./ast";
import { KryptonError, Token } from "./token";

const TYPE_NAMES: readonly string[] = ["i64", "f64", "number", "string", "bool", "void"];
const MAX_EXPR_DEPTH = 400;
const MAX_BLOCK_DEPTH = 200;

export class Parser {
  private current = 0;
  private exprDepth = 0;
  private blockDepth = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): Program {
    const functions: FunctionDecl[] = [];
    const statements: Statement[] = [];
    while (!this.check("eof")) {
      if (this.match("fn")) functions.push(this.functionDecl(this.previous()));
      else statements.push(this.statement());
    }
    return { functions, statements };
  }

  private functionDecl(keyword: Token): FunctionDecl {
    const name = this.consume("identifier", "Expected a function name after 'fn'");
    this.consume("leftParen", "Expected '(' after function name");
    const params: Parameter[] = [];
    if (!this.check("rightParen")) {
      do {
        const p = this.consume("identifier", "Expected a parameter name");
        this.consume("colon", "Expected ':' after parameter name");
        const type = this.typeRef();
        params.push({ name: p.lexeme, type, line: p.line, column: p.column });
      } while (this.match("comma"));
    }
    this.consume("rightParen", "Expected ')' after parameter list");
    let returnType: TypeRef = { name: "void", line: keyword.line, column: keyword.column };
    if (this.match("arrow")) returnType = this.typeRef();
    const body = this.block();
    return { name: name.lexeme, params, returnType, body, line: keyword.line, column: keyword.column };
  }

  private typeRef(): TypeRef {
    const tok = this.consume("identifier", "Expected a type name");
    if (!TYPE_NAMES.includes(tok.lexeme)) {
      this.fail(tok, `Unknown type '${tok.lexeme}' (known types: ${TYPE_NAMES.join(", ")})`);
    }
    return { name: tok.lexeme as TypeName, line: tok.line, column: tok.column };
  }

  private block(): Statement[] {
    const open = this.consume("leftBrace", "Expected '{' to start a block");
    if (++this.blockDepth > MAX_BLOCK_DEPTH) this.fail(open, "Blocks are nested too deeply");
    const statements: Statement[] = [];
    try {
      while (!this.check("rightBrace") && !this.check("eof")) statements.push(this.statement());
    } finally {
      this.blockDepth--;
    }
    this.consume("rightBrace", "Expected '}' to close a block");
    return statements;
  }

  private statement(): Statement {
    const tok = this.peek();
    if (this.match("let", "const")) {
      const keyword = this.previous();
      const name = this.consume("identifier", "Expected a variable name");
      let declaredType: TypeRef | undefined;
      if (this.match("colon")) declaredType = this.typeRef();
      this.consume("equal", "Expected '=' after variable declaration");
      const value = this.expression();
      this.match("semicolon");
      return { kind: "declaration", name: name.lexeme, declaredType, mutable: keyword.kind === "let", value, line: keyword.line, column: keyword.column };
    }
    if (this.match("say")) {
      const keyword = this.previous();
      const value = this.expression();
      this.match("semicolon");
      return { kind: "say", value, line: keyword.line, column: keyword.column };
    }
    if (this.match("if")) {
      const keyword = this.previous();
      const condition = this.expression();
      const thenBranch = this.block();
      let elseBranch: Statement[] | undefined;
      if (this.match("else")) elseBranch = this.block();
      return { kind: "if", condition, thenBranch, elseBranch, line: keyword.line, column: keyword.column };
    }
    if (this.match("while")) {
      const keyword = this.previous();
      const condition = this.expression();
      const body = this.block();
      return { kind: "while", condition, body, line: keyword.line, column: keyword.column };
    }
    if (this.match("return")) {
      const keyword = this.previous();
      if (this.match("semicolon") || this.check("rightBrace") || this.check("eof")) {
        return { kind: "return", line: keyword.line, column: keyword.column };
      }
      const value = this.expression();
      this.match("semicolon");
      return { kind: "return", value, line: keyword.line, column: keyword.column };
    }
    if (this.match("leftBrace")) {
      this.current--;
      const stmts = this.block();
      return { kind: "block", statements: stmts, line: tok.line, column: tok.column };
    }
    // Assignment: identifier directly followed by =, +=, -=, *=, /= or %=.
    if (this.check("identifier")) {
      const next = this.tokens[this.current + 1];
      const assignOps: Record<string, AssignmentOperator> = {
        equal: "=", plusEqual: "+=", minusEqual: "-=", starEqual: "*=", slashEqual: "/=", percentEqual: "%=",
      };
      if (next && assignOps[next.kind]) {
        const nameTok = this.advance();
        const operator = assignOps[this.advance().kind];
        const value = this.expression();
        this.match("semicolon");
        return { kind: "assignment", name: nameTok.lexeme, operator, value, line: nameTok.line, column: nameTok.column };
      }
    }
    if (this.check("identifier")) {
      const value = this.expression();
      if (value.kind !== "call") this.fail(tok, "Expected a statement (let, const, say, if, while, return, assignment, or a function call)");
      this.match("semicolon");
      return { kind: "expression", value, line: value.line, column: value.column };
    }
    this.fail(tok, "Expected a statement (let, const, say, if, while, return, assignment, or a function call)");
  }

  private expression(): Expr {
    if (++this.exprDepth > MAX_EXPR_DEPTH) this.fail(this.peek(), "Expression is nested too deeply");
    try {
      return this.logicalOr();
    } finally {
      this.exprDepth--;
    }
  }

  private logicalOr(): Expr {
    let expr = this.logicalAnd();
    while (this.match("orOr")) {
      const op = this.previous();
      expr = { kind: "binary", operator: "||", left: expr, right: this.logicalAnd(), line: op.line, column: op.column };
    }
    return expr;
  }

  private logicalAnd(): Expr {
    let expr = this.equality();
    while (this.match("andAnd")) {
      const op = this.previous();
      expr = { kind: "binary", operator: "&&", left: expr, right: this.equality(), line: op.line, column: op.column };
    }
    return expr;
  }

  private equality(): Expr {
    let expr = this.comparison();
    while (this.match("equalEqual", "bangEqual")) {
      const opTok = this.previous();
      const operator: BinaryOperator = opTok.kind === "equalEqual" ? "==" : "!=";
      expr = { kind: "binary", operator, left: expr, right: this.comparison(), line: opTok.line, column: opTok.column };
    }
    return expr;
  }

  private comparison(): Expr {
    let expr = this.additive();
    while (this.match("less", "lessEqual", "greater", "greaterEqual")) {
      const opTok = this.previous();
      const operator = ({ less: "<", lessEqual: "<=", greater: ">", greaterEqual: ">=" } as const)[opTok.kind as "less" | "lessEqual" | "greater" | "greaterEqual"];
      expr = { kind: "binary", operator, left: expr, right: this.additive(), line: opTok.line, column: opTok.column };
    }
    return expr;
  }

  private additive(): Expr {
    let expr = this.multiplicative();
    while (this.match("plus", "minus")) {
      const opTok = this.previous();
      const operator: BinaryOperator = opTok.kind === "plus" ? "+" : "-";
      expr = { kind: "binary", operator, left: expr, right: this.multiplicative(), line: opTok.line, column: opTok.column };
    }
    return expr;
  }

  private multiplicative(): Expr {
    let expr = this.unary();
    while (this.match("star", "slash", "percent")) {
      const opTok = this.previous();
      const operator: BinaryOperator = ({ star: "*", slash: "/", percent: "%" } as const)[opTok.kind as "star" | "slash" | "percent"];
      expr = { kind: "binary", operator, left: expr, right: this.unary(), line: opTok.line, column: opTok.column };
    }
    return expr;
  }

  private unary(): Expr {
    if (this.match("minus", "bang")) {
      const opTok = this.previous();
      if (++this.exprDepth > MAX_EXPR_DEPTH) this.fail(opTok, "Expression is nested too deeply");
      try {
        const operand = this.unary();
        return { kind: "unary", operator: opTok.kind === "minus" ? "-" : "!", operand, line: opTok.line, column: opTok.column };
      } finally {
        this.exprDepth--;
      }
    }
    return this.postfix();
  }

  private postfix(): Expr {
    const expr = this.primary();
    if (this.check("leftParen")) {
      if (expr.kind !== "variable") this.fail(this.peek(), "Only a named function can be called in Krypton v0.2");
      this.advance();
      const args: Expr[] = [];
      if (!this.check("rightParen")) {
        do { args.push(this.expression()); } while (this.match("comma"));
      }
      this.consume("rightParen", "Expected ')' after call arguments");
      return { kind: "call", callee: expr.name, args, line: expr.line, column: expr.column };
    }
    return expr;
  }

  private primary(): Expr {
    const tok = this.peek();
    if (this.match("number")) {
      const t = this.previous();
      const raw = t.lexeme;
      const isFloat = /[.eE]/.test(raw);
      return { kind: "number", value: Number(raw), raw, isFloat, line: t.line, column: t.column };
    }
    if (this.match("string")) { const t = this.previous(); return { kind: "string", value: t.lexeme, line: t.line, column: t.column }; }
    if (this.match("true")) { const t = this.previous(); return { kind: "bool", value: true, line: t.line, column: t.column }; }
    if (this.match("false")) { const t = this.previous(); return { kind: "bool", value: false, line: t.line, column: t.column }; }
    if (this.match("identifier")) { const t = this.previous(); return { kind: "variable", name: t.lexeme, line: t.line, column: t.column }; }
    if (this.match("leftParen")) {
      const expr = this.expression();
      this.consume("rightParen", "Expected ')' after expression");
      return expr;
    }
    this.fail(tok, "Expected an expression");
  }

  private match(...kinds: Token["kind"][]): boolean { for (const k of kinds) if (this.check(k)) { this.advance(); return true; } return false; }
  private check(kind: Token["kind"]): boolean { return this.peek().kind === kind; }
  private advance(): Token { if (!this.check("eof")) this.current++; return this.previous(); }
  private peek(): Token { return this.tokens[this.current]; }
  private previous(): Token { return this.tokens[this.current - 1]; }
  private consume(kind: Token["kind"], message: string): Token { if (this.check(kind)) return this.advance(); return this.fail(this.peek(), message); }
  private fail(token: Token, message: string): never { throw new KryptonError(message, token.line, token.column, "KRY2001"); }
}
