import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Program } from "./ast";
import { tokenize } from "./lexer";
import { Parser } from "./parser";
import { KryptonError } from "./token";

/**
 * File loader with `import "path.kr";` support (Krypton v0.3).
 *
 * Imported files contribute their declarations (functions, structs,
 * enums); their top-level statements are not executed and not
 * checked as part of the importing program. Names are merged into
 * one namespace, so duplicate declarations across files are checker
 * errors. Imports are resolved relative to the importing file,
 * loaded once (diamond imports included), and cycles are rejected
 * with KRY2005. The merged program has an empty `imports` list, so
 * the checker and backends see a single program.
 */
/**
 * Read a source file as strict UTF-8 (v0.5.1). Invalid byte sequences
 * are rejected with KRY1004 instead of being silently replaced with
 * U+FFFD, so a corrupted file can never change program meaning.
 */
export function readSourceText(absPath: string, line = 1, column = 1): string {
  const bytes = readFileSync(absPath);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new KryptonError(`Source file '${absPath}' is not valid UTF-8`, line, column, "KRY1004");
  }
}

export function loadProgramFromFile(rootPath: string): Program {
  const rootAbs = resolve(rootPath);
  const cache = new Map<string, Program>();
  const included = new Set<string>();

  const readAndParse = (absPath: string, importerDesc: string, line: number, column: number): Program => {
    const cached = cache.get(absPath);
    if (cached) return cached;
    if (!existsSync(absPath)) {
      if (importerDesc === "") {
        throw new KryptonError(`Cannot read source file '${absPath}'`, 1, 1, "KRY2002");
      }
      throw new KryptonError(`Cannot load import from '${importerDesc}': file not found (${absPath})`, line, column, "KRY2005");
    }
    let source: string;
    try {
      source = readSourceText(absPath, line, column);
    } catch (e) {
      if (e instanceof KryptonError) throw e;
      throw new KryptonError(`Cannot read source file '${absPath}'`, line, column, "KRY2005");
    }
    const program = new Parser(tokenize(source)).parse();
    cache.set(absPath, program);
    return program;
  };

  const collect = (absPath: string, stack: string[], importerDesc: string, line: number, column: number): Program => {
    if (stack.includes(absPath)) {
      throw new KryptonError(`Import cycle detected involving '${absPath}'`, line, column, "KRY2005");
    }
    if (included.has(absPath)) {
      return { functions: [], structs: [], enums: [], imports: [], statements: [], impls: [] };
    }
    included.add(absPath);
    const own = readAndParse(absPath, importerDesc, line, column);
    const merged: Program = { functions: [], structs: [], enums: [], imports: [], statements: [], impls: [] };
    const nextStack = [...stack, absPath];
    for (const imp of own.imports) {
      const depAbs = resolve(dirname(absPath), imp.path);
      const dep = collect(depAbs, nextStack, absPath, imp.line, imp.column);
      merged.functions.push(...dep.functions);
      merged.structs.push(...dep.structs);
      merged.enums.push(...dep.enums);
      merged.impls!.push(...(dep.impls ?? []));
    }
    merged.functions.push(...own.functions);
    merged.structs.push(...own.structs);
    merged.enums.push(...own.enums);
    merged.impls!.push(...(own.impls ?? []));
    // Only the root file's statements run; imported statements are dropped.
    if (absPath === rootAbs) merged.statements = own.statements;
    return merged;
  };

  return collect(rootAbs, [], "", 1, 1);
}
