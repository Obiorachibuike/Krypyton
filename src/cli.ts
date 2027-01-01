#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { emitC } from "./cbackend";
import { emitCraneliftPlan } from "./craneliftPlan";
import { formatProgram } from "./formatter";
import { VERSION } from "./index";
import { interpret, runTests } from "./interpreter";
import { loadProgramFromFile, readSourceText } from "./loader";
import { runLsp } from "./lsp";
import { tokenize } from "./lexer";
import { emitLLVM } from "./llvm";
import { assertKirVerified, optimizeKir, printKir } from "./kir";
import { packageCommand } from "./package";
import { Parser } from "./parser";
import { checkProgramDetailed, KNOWN_CAPABILITIES } from "./semantic";
import { BackendName, createBackend, RuntimeProfile } from "./backend";
import { KryptonError } from "./token";

const COMMANDS = ["check", "run", "build", "emit-llvm", "emit-c", "emit-kir", "emit-cranelift", "test", "fmt", "lint", "init", "new", "lsp", "add", "remove", "update", "audit"];

function usage(): string {
  return [
    `Krypton ${VERSION} - a statically typed native programming language (toolchain)`,
    "",
    "Usage: krypton <command> [options]",
    "",
    "Commands:",
    "  check <file>                 Parse, type-check and ownership-check a file",
    "  run <file>                   Run a file with the development interpreter",
    "  build <file> [-o out] [--backend llvm|c|cranelift] [--opt debug|release] [--runtime minimal|standard] [--capabilities io,hash,...]",
    "                                 --capabilities grants the listed capabilities (needs { ... }); empty list grants none (KRY6002)",
    "                                 Build a native executable (default: llvm via Clang)",
    "  emit-llvm <file> [-o out.ll] Write LLVM IR",
    "  emit-c <file> [-o out.c]     Write generated C11 source",
    "  emit-kir <file> [-o out.kir] [--opt debug|release]",
    "                                 Write the verified KIR intermediate representation (release applies folding/CSE/DCE)",
    "  emit-cranelift <file> [-o out.json]",
    "                                 Write the Cranelift plan document (protocol v1; codegen not yet available)",
    "  lsp                          Start the language server on stdio (see docs/LSP.md)",
    "  test <file>                  Run test_* functions defined in a file",
    "  fmt <file> [-o out]          Format a file in place (or to -o)",
    "  lint <file>                  Check, plus report warnings (unused variables)",
    "  new <directory>              Scaffold a new Krypton project",
    "  init [directory]             Initialise a project in a directory (default '.')",
    "  add <path>                   Add a local path dependency (updates krypton.lock)",
    "  remove <name>                Remove a dependency by name",
    "  update                       Regenerate krypton.lock from krypton.toml",
    "  audit                        Verify manifest, lockfile and dependency paths agree",
    "  version                      Print the Krypton version",
    "  help                         Show this help",
    "",
    "Files may use the .kr, .krypt or legacy .cbs extension.",
  ].join("\n");
}

interface FileArgs {
  file?: string;
  output?: string;
  backend: BackendName;
  opt: "debug" | "release";
  runtime: RuntimeProfile;
  /** Granted capabilities (Stage 4); unset = all known granted. */
  capabilities?: string[];
}

function parseFileArgs(args: string[]): FileArgs {
  const out: FileArgs = { backend: "llvm", opt: "debug", runtime: "standard" };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-o" || arg === "--output") {
      out.output = args[++i];
      if (!out.output) throw new KryptonError("Missing value after -o", 1, 1, "KRY2001");
    } else if (arg === "--backend") {
      const value = args[++i] as BackendName;
      if (!["llvm", "c", "cranelift"].includes(value)) throw new KryptonError(`Unknown backend '${value}' (expected llvm, c or cranelift)`, 1, 1, "KRY2001");
      out.backend = value;
    } else if (arg.startsWith("--backend=")) {
      const value = arg.slice("--backend=".length) as BackendName;
      if (!["llvm", "c", "cranelift"].includes(value)) throw new KryptonError(`Unknown backend '${value}' (expected llvm, c or cranelift)`, 1, 1, "KRY2001");
      out.backend = value;
    } else if (arg === "--opt") {
      const value = args[++i];
      if (value !== "debug" && value !== "release") throw new KryptonError(`Unknown optimisation level '${value}' (expected debug or release)`, 1, 1, "KRY2001");
      out.opt = value;
    } else if (arg.startsWith("--opt=")) {
      const value = arg.slice("--opt=".length);
      if (value !== "debug" && value !== "release") throw new KryptonError(`Unknown optimisation level '${value}' (expected debug or release)`, 1, 1, "KRY2001");
      out.opt = value as "debug" | "release";
    } else if (arg === "--runtime" || arg === "--profile") {
      const value = args[++i];
      if (value !== "minimal" && value !== "standard") throw new KryptonError(`Unknown runtime profile '${value}' (expected minimal or standard)`, 1, 1, "KRY2001");
      out.runtime = value;
    } else if (arg.startsWith("--runtime=") || arg.startsWith("--profile=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (value !== "minimal" && value !== "standard") throw new KryptonError(`Unknown runtime profile '${value}' (expected minimal or standard)`, 1, 1, "KRY2001");
      out.runtime = value;
    } else if (arg === "--capabilities") {
      const value = args[++i];
      if (value === undefined) throw new KryptonError("Missing value after --capabilities", 1, 1, "KRY2001");
      out.capabilities = parseCapabilities(value);
    } else if (arg.startsWith("--capabilities=")) {
      out.capabilities = parseCapabilities(arg.slice("--capabilities=".length));
    } else if (arg.startsWith("-")) {
      throw new KryptonError(`Unknown option '${arg}'`, 1, 1, "KRY2001");
    } else if (!out.file) {
      out.file = arg;
    } else {
      throw new KryptonError(`Unexpected extra argument '${arg}'`, 1, 1, "KRY2001");
    }
  }
  return out;
}

function parseCapabilities(value: string): string[] {
  if (value === "") return [];
  const caps = value.split(",").map((c) => c.trim()).filter((c) => c.length > 0);
  for (const c of caps) {
    if (!KNOWN_CAPABILITIES.includes(c)) {
      throw new KryptonError(`Unknown capability '${c}' (known: ${KNOWN_CAPABILITIES.join(", ")})`, 1, 1, "KRY2001");
    }
  }
  return caps;
}

function loadProgram(file: string, check: boolean, runtime: RuntimeProfile = "standard", capabilities?: string[]) {
  // Loader resolves `import "…"` lines into a single merged program.
  const program = loadProgramFromFile(file);
  const result = check ? checkProgramDetailed(program, { runtimeProfile: runtime, capabilities }) : { warnings: [] as string[] };
  return { program, warnings: result.warnings };
}

function loadRawProgram(file: string) {
  let source: string;
  try {
    source = readSourceText(file);
  } catch (e) {
    if (e instanceof KryptonError) throw e;
    throw new KryptonError(`Cannot read source file '${file}'`, 1, 1, "KRY2002");
  }
  return new Parser(tokenize(source)).parse();
}

function printWarnings(warnings: string[]): void {
  for (const w of warnings) console.error(w);
}

function runBuildTool(tool: string, args: string[], missingHint: string): void {
  const result = spawnSync(tool, args, { stdio: "inherit" });
  if (result.error) {
    throw new KryptonError(`Could not start '${tool}': ${missingHint}`, 1, 1, "KRY9002");
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function scaffold(dir: string): void {
  const target = resolve(dir);
  if (!existsSync(target)) mkdirSync(target, { recursive: true });
  const mainPath = join(target, "main.kr");
  if (existsSync(mainPath)) {
    throw new KryptonError(`'${mainPath}' already exists; refusing to overwrite an existing project`, 1, 1, "KRY2003");
  }
  const name = basename(target).replace(/[^A-Za-z0-9_-]/g, "-") || "krypton-project";
  writeFileSync(join(target, "krypton.toml"), `# Krypton project manifest\nname = "${name}"\nversion = "0.1.0"\n`);
  writeFileSync(mainPath, 'say "Hello from Krypton!"\n');
  console.log(`Created Krypton project '${name}' in ${target}`);
  console.log(`Run it with: krypton run ${join(target, "main.kr")}`);
}

function main(): void {
  const [, , command, ...rest] = process.argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(usage());
    process.exit(command ? 0 : 2);
  }
  if (command === "version" || command === "--version" || command === "-V") {
    console.log(`krypton ${VERSION}`);
    return;
  }
  if (!COMMANDS.includes(command)) {
    console.error(`Unknown command '${command}'`);
    console.error(usage());
    process.exit(2);
  }
  if (command === "lsp") {
    runLsp();
  }
  if (command === "add" || command === "remove" || command === "update" || command === "audit") {
    packageCommand(command, rest);
    return;
  }
  if (command === "init" || command === "new") {
    const dir = rest.find((a) => !a.startsWith("-")) ?? (command === "new" ? undefined : ".");
    if (!dir) {
      console.error("Usage: krypton new <directory>");
      process.exit(2);
    }
    scaffold(dir);
    return;
  }

  const args = parseFileArgs(rest);
  if (!args.file) {
    console.error(usage());
    process.exit(2);
  }
  const file = args.file;

  switch (command) {
    case "check": {
      const { warnings } = loadProgram(file, true, args.runtime, args.capabilities);
      printWarnings(warnings);
      console.log("Krypton: no errors found");
      return;
    }
    case "lint": {
      const { warnings } = loadProgram(file, true, args.runtime, args.capabilities);
      printWarnings(warnings);
      console.log(`Krypton lint: no errors${warnings.length ? `, ${warnings.length} warning(s)` : ""}`);
      return;
    }
    case "run": {
      const { program } = loadProgram(file, false, args.runtime, args.capabilities);
      for (const line of interpret(program, { runtimeProfile: args.runtime, capabilities: args.capabilities })) console.log(line);
      return;
    }
    case "test": {
      const { program } = loadProgram(file, false, args.runtime, args.capabilities);
      const results = runTests(program, { runtimeProfile: args.runtime, capabilities: args.capabilities });
      if (results.length === 0) {
        throw new KryptonError("No test_* functions found in this file", 1, 1, "KRY2004");
      }
      let failed = 0;
      for (const r of results) {
        if (r.passed) console.log(`ok ${r.name}`);
        else { failed++; console.log(`FAIL ${r.name}${r.error ? `: ${r.error}` : ""}`); }
      }
      console.log(`${results.length - failed} passed, ${failed} failed`);
      if (failed > 0) process.exit(1);
      return;
    }
    case "fmt": {
      const program = loadRawProgram(file);
      const formatted = formatProgram(program);
      const target = args.output ?? file;
      writeFileSync(target, formatted);
      console.log(`Formatted ${target}`);
      return;
    }
    case "emit-llvm": {
      const { program } = loadProgram(file, true, args.runtime, args.capabilities);
      const output = args.output ?? `${file}.ll`;
      writeFileSync(output, emitLLVM(program, args.runtime));
      console.log(`LLVM IR written to ${output}`);
      return;
    }
    case "emit-c": {
      const { program } = loadProgram(file, true, args.runtime, args.capabilities);
      const output = args.output ?? `${file}.c`;
      writeFileSync(output, emitC(program, args.runtime));
      console.log(`C source written to ${output}`);
      return;
    }
    case "emit-kir": {
      const { program } = loadProgram(file, true, args.runtime, args.capabilities);
      const output = args.output ?? `${file}.kir`;
      let mod = assertKirVerified(program);
      if (args.opt === "release") mod = optimizeKir(mod);
      writeFileSync(output, printKir(mod));
      console.log(`KIR written to ${output}`);
      return;
    }
    case "emit-cranelift": {
      const { program } = loadProgram(file, true, args.runtime, args.capabilities);
      const output = args.output ?? `${file}.cranelift.json`;
      writeFileSync(output, emitCraneliftPlan(program));
      console.log(`Cranelift plan document written to ${output} (code generation is not available yet; see BACKENDS.md)`);
      return;
    }
    case "build": {
      const { program } = loadProgram(file, true, args.runtime, args.capabilities);
      const artifact = createBackend(args.backend).emit(program, {
        runtime: args.runtime,
        optimization: args.opt,
      });
      const output = args.output ?? "a.out";
      const optFlag = args.opt === "release" ? "-O2" : "-O0";
      const runtimePath = resolve(dirname(__dirname), "runtime", "krypton_runtime.c");
      const runtimeArgs = args.runtime === "standard" ? [runtimePath] : [];
      if (args.runtime === "standard" && !existsSync(runtimePath)) {
        throw new KryptonError(`C runtime source not found at '${runtimePath}'; run the compiler from a Krypton checkout`, 1, 1, "KRY9003");
      }
      if (args.backend === "llvm") {
        const llFile = `${output}.ll`;
        writeFileSync(llFile, artifact.contents as string);
        runBuildTool("clang", [llFile, ...runtimeArgs, optFlag, "-o", output], "install Clang 17+ (for LLVM IR) or rebuild with --backend c using a C compiler");
      } else if (args.backend === "c") {
        const cFile = `${output}.c`;
        writeFileSync(cFile, artifact.contents as string);
        const cc = process.env.CC || "cc";
        runBuildTool(cc, [cFile, ...runtimeArgs, optFlag, "-fwrapv", "-o", output, "-lm", "-pthread"], "install a C11 compiler (cc/gcc/clang) or set the CC environment variable");
      }
      console.log(`Native executable created: ${resolve(output)}`);
      return;
    }
  }
}

try {
  main();
} catch (error) {
  if (error instanceof KryptonError) {
    console.error(error.message);
  } else {
    // Unexpected internal failures: report a stable code, never a stack trace.
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`KRY0001 at 1:1: Internal compiler error (${detail}). Please report this with the Krypton version and the input file.`);
  }
  process.exit(1);
}
