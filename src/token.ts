export type TokenKind =
  | "number" | "string" | "identifier"
  | "let" | "const" | "say" | "true" | "false"
  | "fn" | "if" | "else" | "while" | "return" | "mut" | "struct" | "enum" | "import" | "match" | "spawn"
  | "colon" | "semicolon" | "equal" | "plus" | "minus" | "star" | "slash" | "percent"
  | "leftParen" | "rightParen" | "leftBrace" | "rightBrace" | "comma" | "leftBrack" | "rightBrack"
  | "equalEqual" | "bangEqual" | "less" | "lessEqual" | "greater" | "greaterEqual"
  | "andAnd" | "orOr" | "bang" | "arrow" | "amp" | "dot" | "fatArrow"
  | "plusEqual" | "minusEqual" | "starEqual" | "slashEqual" | "percentEqual"
  | "eof";

export interface Token {
  kind: TokenKind;
  lexeme: string;
  line: number;
  column: number;
}

/**
 * User-facing compiler diagnostic. The message always carries a stable
 * error code and a source location, and deliberately contains no stack
 * trace or host-environment details.
 */
export class KryptonError extends Error {
  constructor(message: string, public readonly line: number, public readonly column: number, public readonly code = "KRY0001") {
    super(`${code} at ${line}:${column}: ${message}`);
    this.name = "KryptonError";
  }
}

/** Legacy name from the ChibuScript v0.1 snapshot; kept for compatibility. */
export const ChibuError = KryptonError;
export type ChibuError = KryptonError;
