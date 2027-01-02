import {
  AssignmentOperator, BinaryOperator, EnumDecl, Expr, FunctionDecl, ImplDecl, ImportDecl,
  MatchArm, MethodDecl, Parameter, Program, ReceiverKind, ResolvedType, Statement, StructDecl, TypeRef,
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
    const structs: StructDecl[] = [];
    const enums: EnumDecl[] = [];
    const imports: ImportDecl[] = [];
    const impls: ImplDecl[] = [];
    const statements: Statement[] = [];
    while (!this.check("eof")) {
      if (this.match("fn")) functions.push(this.functionDecl(this.previous()));
      else if (this.match("struct")) structs.push(this.structDecl(this.previous()));
      else if (this.match("enum")) enums.push(this.enumDecl(this.previous()));
      else if (this.check("identifier") && this.peek().lexeme === "impl" && (this.tokens[this.current + 1]?.kind === "identifier" || this.tokens[this.current + 1]?.kind === "less")) {
        this.advance();
        impls.push(this.implDecl(this.previous()));
      }
      else if (this.match("import")) imports.push(this.importDecl(this.previous()));
      else statements.push(this.statement());
    }
    return { functions, structs, enums, imports, statements, impls };
  }

  private importDecl(keyword: Token): ImportDecl {
    const path = this.consume("string", "Expected a string path after 'import' (e.g. import \"other.kr\";)");
    this.match("semicolon");
    return { path: path.lexeme, line: keyword.line, column: keyword.column };
  }

  /** Optional `<T, U>` type-parameter list after a declaration name. */
  private typeParamList(): { name: string; line: number; column: number }[] | undefined {
    if (!this.check("less")) return undefined;
    this.advance(); // '<'
    const params: { name: string; line: number; column: number }[] = [];
    do {
      const p = this.consume("identifier", "Expected a type parameter name (for example <T>)");
      params.push({ name: p.lexeme, line: p.line, column: p.column });
    } while (this.match("comma"));
    this.consume("greater", "Expected '>' after type parameters");
    return params;
  }

  /** Speculative `<T, ...>` call type arguments: only when a type
   *  list is directly followed by '('. Rewinds on any mismatch so
   *  comparisons like `a < b > (c)` still parse as expressions. */
  private tryCallTypeArgs(): string[] | undefined {
    if (!this.check("less")) return undefined;
    const save = this.current;
    try {
      this.advance(); // '<'
      const args: string[] = [];
      do { args.push(this.typeRef().name); } while (this.match("comma"));
      this.consume("greater", "Expected '>' after type arguments");
      if (!this.check("leftParen")) { this.current = save; return undefined; }
      return args;
    } catch {
      this.current = save;
      return undefined;
    }
  }

  private structDecl(keyword: Token): StructDecl {
    const name = this.consume("identifier", "Expected a struct name after 'struct'");
    const typeParams = this.typeParamList();
    this.consume("leftBrace", "Expected '{' after struct name");
    const fields: StructDecl["fields"] = [];
    while (!this.check("rightBrace") && !this.check("eof")) {
      const f = this.consume("identifier", "Expected a field name in struct declaration");
      this.consume("colon", "Expected ':' after field name");
      const type = this.typeRef();
      fields.push({ name: f.lexeme, type, line: f.line, column: f.column });
      if (!this.match("comma")) break;
    }
    this.consume("rightBrace", "Expected '}' after struct fields");
    return { name: name.lexeme, typeParams, fields, line: keyword.line, column: keyword.column };
  }

  private enumDecl(keyword: Token): EnumDecl {
    const name = this.consume("identifier", "Expected an enum name after 'enum'");
    this.consume("leftBrace", "Expected '{' after enum name");
    const variants: EnumDecl["variants"] = [];
    while (!this.check("rightBrace") && !this.check("eof")) {
      const v = this.consume("identifier", "Expected a variant name in enum declaration");
      variants.push({ name: v.lexeme, line: v.line, column: v.column });
      if (!this.match("comma")) break;
    }
    this.consume("rightBrace", "Expected '}' after enum variants");
    return { name: name.lexeme, variants, line: keyword.line, column: keyword.column };
  }

  private functionDecl(keyword: Token): FunctionDecl {
    const name = this.consume("identifier", "Expected a function name after 'fn'");
    const typeParams = this.typeParamList();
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
    // Optional capability clause: `needs { io, hash }` (Stage 4).
    // `needs` lexes as an identifier; it is only special here.
    let needs: { name: string; line: number; column: number }[] | undefined;
    if (this.check("identifier") && this.peek().lexeme === "needs") {
      this.advance();
      this.consume("leftBrace", "Expected '{' after 'needs'");
      needs = [];
      if (!this.check("rightBrace")) {
        do {
          const c = this.consume("identifier", "Expected a capability name in needs { ... }");
          needs.push({ name: c.lexeme, line: c.line, column: c.column });
        } while (this.match("comma"));
      }
      this.consume("rightBrace", "Expected '}' after capability list");
    }
    const body = this.block();
    return { name: name.lexeme, typeParams, params, returnType, needs, body, line: keyword.line, column: keyword.column };
  }

  private implDecl(keyword: Token): ImplDecl {
    if (this.check("less")) this.fail(this.peek(), "Type parameters go after the type name in an impl block (write: impl Pair<T> { ... })");
    const typeName = this.consume("identifier", "Expected a type name after 'impl'");
    const typeParams = this.typeParamList();
    this.consume("leftBrace", "Expected '{' after impl type");
    const methods: MethodDecl[] = [];
    while (!this.check("rightBrace") && !this.check("eof")) {
      if (!this.match("fn")) this.fail(this.peek(), "Expected a method ('fn name(...) { ... }') inside impl block");
      methods.push(this.methodDecl(this.previous()));
    }
    this.consume("rightBrace", "Expected '}' to close impl block");
    return { typeName: typeName.lexeme, typeParams, methods, line: keyword.line, column: keyword.column };
  }

  /** A method inside an impl block: like a function, plus an optional
   *  receiver (`self`, `&self`, `&mut self`) as the first parameter.
   *  No receiver = associated function (`TypeName.method(...)`). */
  private methodDecl(keyword: Token): MethodDecl {
    const name = this.consume("identifier", "Expected a method name after 'fn'");
    const typeParams = this.typeParamList();
    this.consume("leftParen", "Expected '(' after method name");
    let receiver: ReceiverKind = "assoc";
    const params: Parameter[] = [];
    const parseParam = (): void => {
      const p = this.consume("identifier", "Expected a parameter name");
      this.consume("colon", "Expected ':' after parameter name");
      const type = this.typeRef();
      params.push({ name: p.lexeme, type, line: p.line, column: p.column });
    };
    if (!this.check("rightParen")) {
      const selfAhead =
        this.check("identifier") && this.peek().lexeme === "self" &&
        (this.tokens[this.current + 1]?.kind === "comma" || this.tokens[this.current + 1]?.kind === "rightParen");
      if (this.check("amp")) {
        this.advance();
        const mutable = this.match("mut");
        const selfTok = this.consume("identifier", "Expected 'self' after '&' in a method receiver");
        if (selfTok.lexeme !== "self") this.fail(selfTok, "Expected 'self' after '&' in a method receiver (forms: self, &self, &mut self)");
        receiver = mutable ? "mut" : "shared";
        if (this.match("comma")) { do { parseParam(); } while (this.match("comma")); }
      } else if (selfAhead) {
        this.advance();
        receiver = "value";
        if (this.match("comma")) { do { parseParam(); } while (this.match("comma")); }
      } else {
        do { parseParam(); } while (this.match("comma"));
      }
    }
    this.consume("rightParen", "Expected ')' after parameter list");
    let returnType: TypeRef = { name: "void", line: keyword.line, column: keyword.column };
    if (this.match("arrow")) returnType = this.typeRef();
    let needs: { name: string; line: number; column: number }[] | undefined;
    if (this.check("identifier") && this.peek().lexeme === "needs") {
      this.advance();
      this.consume("leftBrace", "Expected '{' after 'needs'");
      needs = [];
      if (!this.check("rightBrace")) {
        do {
          const c = this.consume("identifier", "Expected a capability name in needs { ... }");
          needs.push({ name: c.lexeme, line: c.line, column: c.column });
        } while (this.match("comma"));
      }
      this.consume("rightBrace", "Expected '}' after capability list");
    }
    const body = this.block();
    return { name: name.lexeme, receiver, typeParams, params, returnType, needs, body, line: keyword.line, column: keyword.column };
  }

  private typeRef(): TypeRef {
    let prefix = "";
    const start = this.peek();
    if (this.match("amp")) {
      prefix = this.match("mut") ? "&mut " : "&";
    }
    if (this.match("leftBrack")) {
      const elem = this.typeRef();
      this.consume("semicolon", "Expected ';' between array element type and length");
      const lenTok = this.consume("number", "Expected an integer array length (for example [i64; 4])");
      if (!/^\d+$/.test(lenTok.lexeme)) this.fail(lenTok, "Array length must be a decimal integer literal");
      this.consume("rightBrack", "Expected ']' after array type");
      return { name: `${prefix}[${elem.name}; ${lenTok.lexeme}]`, line: start.line, column: start.column };
    }
    const tok = this.consume("identifier", "Expected a type name");
    // Bounded-integer refinement (Stage 4): i64[lo, hi], e.g. i64[0, 255].
    // The canonical written form has no spaces; the checker resolves
    // it to the same canonical resolved form.
    if (tok.lexeme === "i64" && this.check("leftBrack")) {
      this.advance(); // '['
      const bound = (): string => {
        const neg = this.match("minus");
        const n = this.consume("number", "Expected an integer bound in i64[lo, hi]");
        if (!/^\d+$/.test(n.lexeme)) this.fail(n, "Refinement bounds must be decimal integers");
        return neg ? `-${n.lexeme}` : n.lexeme;
      };
      const lo = bound();
      this.consume("comma", "Expected ',' between refinement bounds");
      const hi = bound();
      this.consume("rightBrack", "Expected ']' after refinement bounds");
      return { name: `${prefix}i64[${lo},${hi}]`, line: start.line, column: start.column };
    }
    // Generic type arguments (Stage 4): Pair<i64>, Option<string>,
    // chan<i64>. Kept in written form; the checker validates arity
    // and resolves each argument.
    if (this.check("less")) {
      this.advance(); // '<'
      const args: string[] = [];
      do {
        args.push(this.typeRef().name);
      } while (this.match("comma"));
      this.consume("greater", "Expected '>' after type arguments");
      return { name: `${prefix}${tok.lexeme}<${args.join(", ")}>`, line: start.line, column: start.column };
    }
    // Primitive names are validated here; named struct/enum types are
    // validated by the checker, which knows the declared types.
    return { name: prefix + tok.lexeme, line: start.line, column: start.column };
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
    if (this.match("match")) {
      const keyword = this.previous();
      const subject = this.expression();
      this.consume("leftBrace", "Expected '{' after match subject");
      const arms: MatchArm[] = [];
      while (!this.check("rightBrace") && !this.check("eof")) {
        const first = this.consume("identifier", "Expected a match pattern (Enum.Variant or _)");
        let pattern: MatchArm["pattern"] = null;
        if (first.lexeme !== "_") {
          this.consume("dot", "Expected '.' between enum name and variant in match pattern");
          const variant = this.consume("identifier", "Expected a variant name in match pattern");
          // `Enum._` is accepted as a spelling of the wildcard arm.
          if (variant.lexeme !== "_") pattern = { enumName: first.lexeme, variant: variant.lexeme };
        }
        this.consume("fatArrow", "Expected '=>' after match pattern");
        const body = this.block();
        arms.push({ pattern, body, line: first.line, column: first.column });
      }
      this.consume("rightBrace", "Expected '}' after match arms");
      return { kind: "match", subject, arms, line: keyword.line, column: keyword.column };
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
    // Assignment: a place (variable, field chain, or *reference) followed
    // by =, +=, -=, *=, /= or %=. Places are tried speculatively and the
    // token position is restored when no assignment operator follows.
    if (this.check("identifier", "star", "leftParen")) {
      const saved = this.current;
      const savedDepth = this.exprDepth;
      try {
        const target = this.placeChain();
        const nextKind = this.peek().kind;
        const assignOps: Record<string, AssignmentOperator> = {
          equal: "=", plusEqual: "+=", minusEqual: "-=", starEqual: "*=", slashEqual: "/=", percentEqual: "%=",
        };
        if (assignOps[nextKind]) {
          const operator = assignOps[this.advance().kind];
          const value = this.expression();
          this.match("semicolon");
          return { kind: "assignment", target, operator, value, line: target.line, column: target.column };
        }
      } catch (e) {
        if (!(e instanceof KryptonError)) throw e;
      }
      this.current = saved;
      this.exprDepth = savedDepth;
    }
    if (this.check("identifier")) {
      const value = this.expression();
      if (value.kind !== "call" && value.kind !== "methodCall") this.fail(tok, "Expected a statement (let, const, say, if, while, match, return, assignment, or a function call)");
      this.match("semicolon");
      return { kind: "expression", value, line: value.line, column: value.column };
    }
    this.fail(tok, "Expected a statement (let, const, say, if, while, match, return, assignment, or a function call)");
  }

  /** A place: variable/field chain, optionally dereferenced, e.g. `x`, `p.x`, `*r`, `(*r).x`. */
  private placeChain(): Expr {
    let expr: Expr;
    if (this.match("star")) {
      const op = this.previous();
      expr = { kind: "unary", operator: "*", operand: this.placeChain(), line: op.line, column: op.column };
    } else {
      expr = this.primary();
    }
    for (;;) {
      if (this.match("dot")) {
        const dot = this.previous();
        const name = this.consume("identifier", "Expected a field name after '.'");
        expr = { kind: "field", object: expr, name: name.lexeme, line: dot.line, column: dot.column };
      } else if (this.match("leftBrack")) {
        const brack = this.previous();
        const index = this.expression();
        this.consume("rightBrack", "Expected ']' after array index");
        expr = { kind: "index", object: expr, index, line: brack.line, column: brack.column };
      } else {
        break;
      }
    }
    return expr;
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
    if (this.match("amp")) {
      const opTok = this.previous();
      const mutable = this.match("mut");
      if (++this.exprDepth > MAX_EXPR_DEPTH) this.fail(opTok, "Expression is nested too deeply");
      try {
        const operand = this.placeChain();
        return { kind: "reference", mutable, operand, line: opTok.line, column: opTok.column };
      } finally {
        this.exprDepth--;
      }
    }
    if (this.match("minus", "bang", "star")) {
      const opTok = this.previous();
      if (++this.exprDepth > MAX_EXPR_DEPTH) this.fail(opTok, "Expression is nested too deeply");
      try {
        const operand = this.unary();
        const operator = opTok.kind === "minus" ? "-" : opTok.kind === "bang" ? "!" : "*";
        return { kind: "unary", operator: operator as "-" | "!" | "*", operand, line: opTok.line, column: opTok.column };
      } finally {
        this.exprDepth--;
      }
    }
    return this.postfix();
  }

  private postfix(): Expr {
    let expr = this.primary();
    for (;;) {
      if (this.match("dot")) {
        const dot = this.previous();
        const name = this.consume("identifier", "Expected a field or variant name after '.'");
        expr = { kind: "field", object: expr, name: name.lexeme, line: dot.line, column: dot.column };
        continue;
      }
      if (this.match("leftBrack")) {
        const open = this.previous();
        const index = this.expression();
        this.consume("rightBrack", "Expected ']' after array index");
        expr = { kind: "index", object: expr, index, line: open.line, column: open.column };
        continue;
      }
      const callTypeArgs = expr.kind === "variable" ? this.tryCallTypeArgs() : undefined;
      if (this.check("leftParen")) {
        if (expr.kind !== "variable" && expr.kind !== "field") this.fail(this.peek(), "Only a named function can be called in Krypton v0.4");
        this.advance();
        const args: Expr[] = [];
        if (!this.check("rightParen")) {
          do { args.push(this.expression()); } while (this.match("comma"));
        }
        this.consume("rightParen", "Expected ')' after call arguments");
        expr = expr.kind === "field"
          ? { kind: "methodCall", receiver: expr.object, name: expr.name, args, line: expr.line, column: expr.column }
          : { kind: "call", callee: expr.name, args, ...(callTypeArgs ? { typeArgs: callTypeArgs as ResolvedType[] } : {}), line: expr.line, column: expr.column };
        continue;
      }
      break;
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
    if (this.match("leftBrack")) {
      const open = this.previous();
      const elements: Expr[] = [];
      if (!this.check("rightBrack")) {
        do { elements.push(this.expression()); } while (this.match("comma"));
      }
      this.consume("rightBrack", "Expected ']' after array literal elements");
      return { kind: "arrayLiteral", elements, line: open.line, column: open.column };
    }
    if (this.match("spawn")) {
      const t = this.previous();
      const nameTok = this.consume("identifier", "Expected a function name after 'spawn' (for example: spawn worker(chan))");
      const spawnTypeArgs = this.tryCallTypeArgs();
      this.consume("leftParen", "Expected '(' after spawned function name");
      const args: Expr[] = [];
      if (!this.check("rightParen")) {
        do { args.push(this.expression()); } while (this.match("comma"));
      }
      this.consume("rightParen", "Expected ')' after spawn arguments");
      return { kind: "spawn", name: nameTok.lexeme, args, ...(spawnTypeArgs ? { typeArgs: spawnTypeArgs as ResolvedType[] } : {}), line: t.line, column: t.column };
    }
    if (this.match("identifier")) {
      const t = this.previous();
      // Channel creation: chan<elem>()
      if (t.lexeme === "chan" && this.check("less")) {
        this.advance(); // '<'
        const elem = this.typeRef();
        this.consume("greater", "Expected '>' after channel element type in chan<elem>()");
        this.consume("leftParen", "Expected '()' after chan<elem> (channel creation takes no arguments)");
        this.consume("rightParen", "Expected '()' after chan<elem> (channel creation takes no arguments)");
        return { kind: "chanCreate", elem: elem.name, line: t.line, column: t.column };
      }
      // Struct literal lookahead: Name { field: value, ... } or
      // Name<args> { ... } (generic instantiation, Stage 4). For the
      // generic form, scan ahead for the matching '>' followed by
      // '{' ident ':' without consuming anything (a '<' here could
      // otherwise be a comparison in the enclosing expression).
      let typeName = t.lexeme;
      let isLiteral = false;
      const at = (i: number) => this.tokens[i];
      if (at(this.current)?.kind === "leftBrace" && at(this.current + 1)?.kind === "identifier" && at(this.current + 2)?.kind === "colon") {
        isLiteral = true;
      } else if (at(this.current)?.kind === "less") {
        let depth = 0;
        let j = this.current;
        while (j < this.tokens.length) {
          const k = this.tokens[j].kind;
          if (k === "less") depth++;
          else if (k === "greater") { depth--; if (depth === 0) break; }
          else if (k === "eof") break;
          j++;
        }
        if (depth === 0 && at(j + 1)?.kind === "leftBrace" && at(j + 2)?.kind === "identifier" && at(j + 3)?.kind === "colon") {
          this.advance(); // '<'
          const args: string[] = [];
          do { args.push(this.typeRef().name); } while (this.match("comma"));
          this.consume("greater", "Expected '>' after type arguments in struct literal");
          typeName = `${t.lexeme}<${args.join(", ")}>`;
          isLiteral = true;
        }
      }
      if (isLiteral) {
        this.advance(); // consume '{'
        const fields: Extract<Expr, { kind: "structLiteral" }>["fields"] = [];
        do {
          const fname = this.consume("identifier", "Expected a field name in struct literal");
          this.consume("colon", "Expected ':' after field name in struct literal");
          const value = this.expression();
          fields.push({ name: fname.lexeme, value, line: fname.line, column: fname.column });
        } while (this.match("comma"));
        this.consume("rightBrace", "Expected '}' after struct literal fields");
        return { kind: "structLiteral", typeName, fields, line: t.line, column: t.column };
      }
      return { kind: "variable", name: t.lexeme, line: t.line, column: t.column };
    }
    if (this.match("leftParen")) {
      const expr = this.expression();
      this.consume("rightParen", "Expected ')' after expression");
      return expr;
    }
    this.fail(tok, "Expected an expression");
  }

  private match(...kinds: Token["kind"][]): boolean { for (const k of kinds) if (this.check(k)) { this.advance(); return true; } return false; }
  private check(kind: Token["kind"], ...more: Token["kind"][]): boolean {
    const kinds = [kind, ...more];
    return kinds.includes(this.peek().kind);
  }
  private advance(): Token { if (!this.check("eof")) this.current++; return this.previous(); }
  private peek(): Token { return this.tokens[this.current]; }
  private previous(): Token { return this.tokens[this.current - 1]; }
  private consume(kind: Token["kind"], message: string): Token { if (this.check(kind)) return this.advance(); return this.fail(this.peek(), message); }
  private fail(token: Token, message: string): never { throw new KryptonError(message, token.line, token.column, "KRY2001"); }
}
