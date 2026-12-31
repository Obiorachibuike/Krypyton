import { existsSync, readSync } from "node:fs";
import { checkProgramDetailed } from "./semantic";
import { tokenize } from "./lexer";
import { loadProgramFromFile } from "./loader";
import { Parser } from "./parser";
import { KryptonError } from "./token";
import { Expr, Program, Statement } from "./ast";

/**
 * Language Server Protocol server for Krypton (stdio transport).
 *
 * Implemented in v0.3:
 *  - initialize / shutdown / exit lifecycle
 *  - textDocument/didOpen, didChange (full sync), didClose with
 *    publishDiagnostics from the real checker (errors severity 1,
 *    warnings severity 2, stable KRY codes attached)
 *  - textDocument/hover for functions, structs, enums, built-ins,
 *    parameters and variables (from the parsed AST + declarations)
 *  - textDocument/documentSymbol for top-level declarations
 *
 * Single-buffer documents are checked as single files; if the buffer
 * uses imports and the file exists on disk, diagnostics are computed
 * from the loaded (merged) program instead.
 */

interface LspError { code: string; line: number; column: number; message: string; severity: 1 | 2; }

function stripCodePrefix(message: string): string {
  const m = /^KRY[A-Z]?\d+ at \d+:\d+: (.*)$/.exec(message);
  return m ? m[1] : message;
}

function parseLoc(message: string): { line: number; column: number } {
  const m = /at (\d+):(\d+):/.exec(message);
  return m ? { line: Number(m[1]), column: Number(m[2]) } : { line: 1, column: 1 };
}

function uriToPath(uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  try {
    return decodeURIComponent(uri.slice("file://".length));
  } catch {
    return null;
  }
}

function diagnosticsFor(uri: string, text: string): LspError[] {
  const errors: LspError[] = [];
  let program: Program;
  try {
    program = new Parser(tokenize(text)).parse();
  } catch (e) {
    if (e instanceof KryptonError) {
      errors.push({ code: e.code, line: e.line, column: e.column, message: stripCodePrefix(e.message), severity: 1 });
      return errors;
    }
    throw e;
  }
  try {
    if (program.imports.length > 0) {
      const path = uriToPath(uri);
      if (path && existsSync(path)) program = loadProgramFromFile(path);
    }
    const result = checkProgramDetailed(program);
    for (const w of result.warnings) {
      const loc = parseLoc(w);
      const code = (/^(KRY[A-Z0-9]+)/.exec(w) ?? ["", "KRYW001"])[1];
      errors.push({ code, line: loc.line, column: loc.column, message: stripCodePrefix(w), severity: 2 });
    }
  } catch (e) {
    if (e instanceof KryptonError) {
      // Imports that cannot be loaded from a buffer fall back to the
      // single-file KRY2005 diagnostic, which is still informative.
      errors.push({ code: e.code, line: e.line, column: e.column, message: stripCodePrefix(e.message), severity: 1 });
    } else {
      throw e;
    }
  }
  return errors;
}

const BUILTIN_DOCS: Record<string, string> = {
  len: "```krypton\nfn len(s: string) -> i64\n```\nByte length of a string.",
  sha256: "```krypton\nfn sha256(s: string) -> string\n```\nLowercase hex SHA-256 digest (standard profile).",
  abs: "```krypton\nfn abs(x: i64) -> i64\nfn abs(x: f64) -> f64\n```\nAbsolute value.",
  min: "```krypton\nfn min(a: i64, b: i64) -> i64\n```\nSmaller of two values of the same numeric type.",
  max: "```krypton\nfn max(a: i64, b: i64) -> i64\n```\nLarger of two values of the same numeric type.",
  i64: "```krypton\nfn i64(x: numeric) -> i64\n```\nCast to i64 (truncates toward zero).",
  f64: "```krypton\nfn f64(x: numeric) -> f64\n```\nCast to f64.",
  send: "```krypton\nfn send(c: chan<T>, v: T) -> void\n```\nSend a value on a channel (never blocks; queues are unbounded).",
  recv: "```krypton\nfn recv(c: chan<T>) -> T\n```\nReceive the oldest queued value, blocking while the channel is empty.",
  join: "```krypton\nfn join(t: task) -> void\n```\nWait for a spawned task to finish. Consumes the task handle.",
  dup: "```krypton\nfn dup(c: chan<T>) -> chan<T>\n```\nAnother handle to the same channel (for handing one end to a spawned task).",
  spawn: "```krypton\nspawn worker(args) -> task\n```\nStart worker on a new thread/task. Arguments are transferred by value; references may not cross threads.",
  chan: "```krypton\nchan<i64>() -> chan<i64>\n```\nCreate a channel. Element type must be i64, f64 or bool in v0.3.",
};

function wordAt(text: string, line: number, character: number): { word: string; start: number; end: number } | null {
  const lines = text.split("\n");
  const row = lines[line];
  if (row === undefined) return null;
  const isWord = (ch: string) => /[A-Za-z0-9_]/.test(ch);
  if (character >= row.length || !isWord(row[character] ?? "")) {
    // Allow the cursor just past the end of a word.
    if (character === 0 || !isWord(row[character - 1] ?? "")) return null;
  }
  let start = Math.min(character, row.length - 1);
  while (start > 0 && isWord(row[start - 1])) start--;
  let end = start;
  while (end < row.length && isWord(row[end])) end++;
  if (start === end) return null;
  return { word: row.slice(start, end), start, end };
}

function collectDeclarations(program: Program): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  for (const fn of program.functions) {
    const params = fn.params.map((p) => `${p.name}: ${p.type.name}`).join(", ");
    const ret = fn.returnType.name === "void" ? "" : ` -> ${fn.returnType.name}`;
    out.push({ name: fn.name, text: `\`\`\`krypton\nfn ${fn.name}(${params})${ret}\n\`\`\`` });
    for (const p of fn.params) {
      out.push({ name: p.name, text: `**parameter** \`${p.name}: ${p.type.name}\` of \`${fn.name}\`` });
    }
  }
  for (const s of program.structs) {
    const fields = s.fields.map((f) => `${f.name}: ${f.type.name}`).join(", ");
    out.push({ name: s.name, text: `\`\`\`krypton\nstruct ${s.name} { ${fields} }\n\`\`\`` });
  }
  for (const e of program.enums) {
    out.push({ name: e.name, text: `\`\`\`krypton\nenum ${e.name} { ${e.variants.map((v) => v.name).join(", ")} }\n\`\`\`` });
  }
  const walkStmts = (stmts: Statement[]): void => {
    for (const s of stmts) {
      if (s.kind === "declaration") {
        const ann = s.declaredType ? `: ${s.declaredType.name}` : "";
        out.push({
          name: s.name,
          text: `**${s.mutable ? "let" : "const"}** \`${s.name}${ann}\`${s.declaredType ? "" : " (type inferred by the checker)"}`,
        });
      }
      if (s.kind === "if") { walkStmts(s.thenBranch); if (s.elseBranch) walkStmts(s.elseBranch); }
      if (s.kind === "while") walkStmts(s.body);
      if (s.kind === "block") walkStmts(s.statements);
      if (s.kind === "match") for (const a of s.arms) walkStmts(a.body);
    }
  };
  for (const fn of program.functions) walkStmts(fn.body);
  walkStmts(program.statements);
  return out;
}

class LspServer {
  private docs = new Map<string, string>();
  private shutdownReceived = false;
  private buffer: Uint8Array = new Uint8Array(0);
  private encoder = new TextEncoder();
  private decoder = new TextDecoder();

  run(): void {
    for (;;) {
      const msg = this.readMessage();
      if (msg === null) process.exit(this.shutdownReceived ? 0 : 1);
      const response = this.handle(msg);
      if (response !== null) this.send(response);
    }
  }

  private fill(): boolean {
    const chunk = Buffer.alloc(4096);
    let n: number;
    try {
      n = readSync(0, chunk, 0, chunk.length, null);
    } catch {
      return false;
    }
    if (n === 0) return false;
    const slice = chunk.slice(0, n) as Uint8Array;
    const joined = new Uint8Array(this.buffer.length + slice.length);
    joined.set(this.buffer, 0);
    joined.set(slice, this.buffer.length);
    this.buffer = joined;
    return true;
  }

  private readMessage(): Record<string, any> | null {
    for (;;) {
      const headerEnd = findHeaderEnd(this.buffer);
      if (headerEnd >= 0) {
        const header = this.decoder.decode(this.buffer.slice(0, headerEnd));
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) throw new Error("LSP: missing Content-Length header");
        const len = Number(m[1]);
        const bodyStart = headerEnd + 4;
        if (this.buffer.length >= bodyStart + len) {
          const body = this.decoder.decode(this.buffer.slice(bodyStart, bodyStart + len));
          this.buffer = this.buffer.slice(bodyStart + len);
          return JSON.parse(body) as Record<string, any>;
        }
      }
      if (!this.fill()) return null;
    }
  }

  private send(payload: Record<string, unknown>): void {
    const body = JSON.stringify(payload);
    const header = `Content-Length: ${this.encoder.encode(body).length}\r\n\r\n`;
    process.stdout.write(header + body);
  }

  private publishDiagnostics(uri: string): Record<string, unknown> {
    const text = this.docs.get(uri) ?? "";
    const diags = diagnosticsFor(uri, text).map((d) => ({
      range: {
        start: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column - 1) },
        end: { line: Math.max(0, d.line - 1), character: Math.max(0, d.column) },
      },
      severity: d.severity,
      code: d.code,
      source: "krypton",
      message: d.message,
    }));
    return { jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: diags } };
  }

  private handle(msg: Record<string, any>): Record<string, unknown> | null {
    const id = msg.id;
    const method = String(msg.method ?? "");
    const params = (msg.params ?? {}) as Record<string, any>;
    const result = (value: unknown): Record<string, unknown> => ({ jsonrpc: "2.0", id, result: value });
    const error = (code: number, message: string): Record<string, unknown> => ({ jsonrpc: "2.0", id, error: { code, message } });

    switch (method) {
      case "initialize":
        return result({
          capabilities: {
            textDocumentSync: 1,
            hoverProvider: true,
            documentSymbolProvider: true,
          },
          serverInfo: { name: "krypton-language-server", version: "0.3.0" },
        });
      case "initialized":
        return null;
      case "shutdown":
        this.shutdownReceived = true;
        return result(null);
      case "exit":
        process.exit(this.shutdownReceived ? 0 : 1);
      case "textDocument/didOpen": {
        const td = params.textDocument as { uri: string; text: string };
        this.docs.set(td.uri, td.text);
        return this.publishDiagnostics(td.uri);
      }
      case "textDocument/didChange": {
        const td = params.textDocument as { uri: string };
        const changes = params.contentChanges as { text: string }[];
        const last = changes[changes.length - 1];
        if (last) this.docs.set(td.uri, last.text);
        return this.publishDiagnostics(td.uri);
      }
      case "textDocument/didClose": {
        const td = params.textDocument as { uri: string };
        this.docs.delete(td.uri);
        return { jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: td.uri, diagnostics: [] } };
      }
      case "textDocument/hover": {
        const td = params.textDocument as { uri: string };
        const pos = params.position as { line: number; character: number };
        const text = this.docs.get(td.uri);
        if (text === undefined) return result(null);
        const found = wordAt(text, pos.line, pos.character);
        if (!found) return result(null);
        let value: string | undefined = BUILTIN_DOCS[found.word];
        if (!value) {
          try {
            const program = new Parser(tokenize(text)).parse();
            const decl = collectDeclarations(program).find((d) => d.name === found.word);
            value = decl?.text;
          } catch {
            value = undefined;
          }
        }
        if (!value) return result(null);
        return result({
          contents: { kind: "markdown", value },
          range: {
            start: { line: pos.line, character: found.start },
            end: { line: pos.line, character: found.end },
          },
        });
      }
      case "textDocument/documentSymbol": {
        const td = params.textDocument as { uri: string };
        const text = this.docs.get(td.uri);
        if (text === undefined) return result([]);
        try {
          const program = new Parser(tokenize(text)).parse();
          const sym = (name: string, kind: number, line: number, column: number) => ({
            name,
            kind,
            range: {
              start: { line: line - 1, character: column - 1 },
              end: { line: line - 1, character: column - 1 + name.length },
            },
            selectionRange: {
              start: { line: line - 1, character: column - 1 },
              end: { line: line - 1, character: column - 1 + name.length },
            },
          });
          return result([
            ...program.functions.map((f) => sym(f.name, 12, f.line, f.column)),
            ...program.structs.map((s) => sym(s.name, 23, s.line, s.column)),
            ...program.enums.map((e) => sym(e.name, 10, e.line, e.column)),
          ]);
        } catch {
          return result([]);
        }
      }
      default:
        if (id !== undefined && id !== null) return error(-32601, `Method not found: ${method}`);
        return null;
    }
  }
}

function findHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

export function runLsp(): void {
  new LspServer().run();
}
