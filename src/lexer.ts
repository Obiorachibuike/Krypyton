import { KryptonError, Token, TokenKind } from "./token";

const keywords: Record<string, TokenKind> = {
  let: "let", const: "const", say: "say", true: "true", false: "false",
  fn: "fn", if: "if", else: "else", while: "while", return: "return", mut: "mut",
  struct: "struct", enum: "enum", import: "import", match: "match", spawn: "spawn",
};

const twoChar: Record<string, TokenKind> = {
  "==": "equalEqual", "!=": "bangEqual", "<=": "lessEqual", ">=": "greaterEqual",
  "&&": "andAnd", "||": "orOr", "->": "arrow", "=>": "fatArrow",
  "+=": "plusEqual", "-=": "minusEqual", "*=": "starEqual", "/=": "slashEqual", "%=": "percentEqual",
};

const single: Record<string, TokenKind> = {
  ":": "colon", ";": "semicolon", "=": "equal", "+": "plus", "-": "minus",
  "*": "star", "/": "slash", "%": "percent", "(": "leftParen", ")": "rightParen",
  "{": "leftBrace", "}": "rightBrace", ",": "comma", "[": "leftBrack", "]": "rightBrack",
  "<": "less", ">": "greater", "!": "bang", "&": "amp", ".": "dot",
};

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0, line = 1, column = 1;
  const push = (kind: TokenKind, start: number, startLine: number, startColumn: number) => {
    tokens.push({ kind, lexeme: source.slice(start, i), line: startLine, column: startColumn });
  };

  while (i < source.length) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\r") { i++; column++; continue; }
    if (ch === "\n") { i++; line++; column = 1; continue; }
    if (ch === "#" || (ch === "/" && source[i + 1] === "/")) {
      while (i < source.length && source[i] !== "\n") { i++; column++; }
      continue;
    }
    const start = i, startLine = line, startColumn = column;
    if (/[0-9]/.test(ch)) {
      while (i < source.length && /[0-9]/.test(source[i])) { i++; column++; }
      if (source[i] === "." && /[0-9]/.test(source[i + 1] ?? "")) {
        i++; column++;
        while (i < source.length && /[0-9]/.test(source[i])) { i++; column++; }
      }
      // Exponent part, only when well-formed digits follow (optionally signed).
      if (source[i] === "e" || source[i] === "E") {
        let j = i + 1;
        if (source[j] === "+" || source[j] === "-") j++;
        if (/[0-9]/.test(source[j] ?? "")) {
          column += j - i; i = j;
          while (i < source.length && /[0-9]/.test(source[i])) { i++; column++; }
        }
      }
      push("number", start, startLine, startColumn); continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i])) { i++; column++; }
      const word = source.slice(start, i);
      tokens.push({ kind: keywords[word] ?? "identifier", lexeme: word, line: startLine, column: startColumn });
      continue;
    }
    if (ch === '"') {
      i++; column++;
      let value = "";
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\n") throw new KryptonError("Unterminated string literal", startLine, startColumn, "KRY1002");
        if (source[i] === "\\") {
          i++; column++;
          const escaped = source[i];
          if (escaped === "0") {
            throw new KryptonError(
              "Escape sequence '\\0' is not supported: strings cannot contain embedded NUL characters yet (native backends use NUL-terminated strings; length-aware strings are planned)",
              line, column, "KRY1003",
            );
          }
          const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
          if (escaped === undefined || map[escaped] === undefined) throw new KryptonError(`Unsupported escape sequence '\\${escaped ?? ""}' (supported: \\n \\t \\r \\" \\\\)`, line, column, "KRY1003");
          value += map[escaped]; i++; column++;
        } else if (source[i] === "\0") {
          throw new KryptonError(
            "Embedded NUL character in string literal is not supported yet (length-aware strings are planned)",
            line, column, "KRY1003",
          );
        } else { value += source[i++]; column++; }
      }
      if (source[i] !== '"') throw new KryptonError("Unterminated string literal", startLine, startColumn, "KRY1002");
      i++; column++;
      tokens.push({ kind: "string", lexeme: value, line: startLine, column: startColumn });
      continue;
    }
    const pair = source.slice(i, i + 2);
    const pairKind = twoChar[pair];
    if (pairKind) { i += 2; column += 2; push(pairKind, start, startLine, startColumn); continue; }
    if (ch === "|") {
      throw new KryptonError(`Unexpected character '${ch}' (use '||' for the logical operator)`, line, column, "KRY1001");
    }
    const kind = single[ch];
    if (kind) { i++; column++; push(kind, start, startLine, startColumn); continue; }
    throw new KryptonError(`Unexpected character '${ch}'`, line, column, "KRY1001");
  }
  tokens.push({ kind: "eof", lexeme: "", line, column });
  return tokens;
}
