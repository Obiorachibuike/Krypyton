import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { KryptonError } from "./token";

/**
 * Krypton package manifest + lockfile management (v0.3, local paths).
 *
 * `krypton.toml` subset understood by this module:
 *
 *   name = "my-project"
 *   version = "0.1.0"
 *
 *   [dependencies]
 *   foo = { path = "../foo" }
 *
 * `krypton.lock` is a generated JSON lockfile recording the resolved
 * version of every path dependency. Commands:
 *  - add <path>     add/update a path dependency and refresh the lock
 *  - remove <name>  remove a dependency and refresh the lock
 *  - update         regenerate the lock from the manifest
 *  - audit          verify manifest ↔ lockfile ↔ filesystem agreement
 *
 * Compilation does not yet consume dependencies automatically;
 * packages are brought into a program with module imports, e.g.
 * `import "../foo/lib.kr";`. Registry-based resolution is planned.
 */
export interface Manifest {
  name: string;
  version: string;
  dependencies: Map<string, { path: string }>;
}

export interface LockEntry {
  name: string;
  path: string;
  version: string;
}

const NAME_LINE = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"\s*$/;
const DEP_LINE = /^([A-Za-z0-9_-]+)\s*=\s*\{\s*path\s*=\s*"([^"]*)"\s*\}\s*$/;

export function parseManifest(text: string, where = "krypton.toml"): Manifest {
  const manifest: Manifest = { name: "", version: "", dependencies: new Map() };
  let inDeps = false;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line === "[dependencies]") { inDeps = true; continue; }
    if (line.startsWith("[")) { inDeps = false; continue; }
    if (inDeps) {
      const m = DEP_LINE.exec(line);
      if (!m) {
        throw new KryptonError(`Invalid dependency entry in ${where}: '${line}' (expected: name = { path = "..." })`, 1, 1, "KRY2006");
      }
      manifest.dependencies.set(m[1], { path: m[2] });
    } else {
      const m = NAME_LINE.exec(line);
      if (!m) throw new KryptonError(`Invalid line in ${where}: '${line}'`, 1, 1, "KRY2006");
      if (m[1] === "name") manifest.name = m[2];
      else if (m[1] === "version") manifest.version = m[2];
    }
  }
  if (!manifest.name) throw new KryptonError(`${where} is missing a name = "..." entry`, 1, 1, "KRY2006");
  return manifest;
}

export function formatManifest(manifest: Manifest): string {
  const lines = [
    `# Krypton project manifest`,
    `name = "${manifest.name}"`,
    `version = "${manifest.version || "0.1.0"}"`,
  ];
  if (manifest.dependencies.size > 0) {
    lines.push("", "[dependencies]");
    for (const name of [...manifest.dependencies.keys()].sort()) {
      lines.push(`${name} = { path = "${manifest.dependencies.get(name)!.path}" }`);
    }
  }
  return lines.join("\n") + "\n";
}

export function findManifest(dir: string): { manifest: Manifest; dir: string } {
  const manifestPath = join(dir, "krypton.toml");
  if (!existsSync(manifestPath)) {
    throw new KryptonError(`No krypton.toml found in ${dir} (run 'krypton init' first)`, 1, 1, "KRY2006");
  }
  return { manifest: parseManifest(readFileSync(manifestPath, "utf8"), manifestPath), dir };
}

function depVersion(dir: string, depPath: string): string {
  const abs = resolve(dir, depPath);
  const manifestPath = join(abs, "krypton.toml");
  if (!existsSync(manifestPath)) {
    throw new KryptonError(`Dependency at '${abs}' has no krypton.toml`, 1, 1, "KRY2006");
  }
  const m = parseManifest(readFileSync(manifestPath, "utf8"), manifestPath);
  return m.version || "0.0.0";
}

export function buildLock(dir: string, manifest: Manifest): LockEntry[] {
  const entries: LockEntry[] = [];
  for (const name of [...manifest.dependencies.keys()].sort()) {
    const dep = manifest.dependencies.get(name)!;
    entries.push({ name, path: dep.path, version: depVersion(dir, dep.path) });
  }
  return entries;
}

export function writeLock(dir: string, entries: LockEntry[]): void {
  const lock = { lockVersion: 1, dependencies: entries };
  writeFileSync(join(dir, "krypton.lock"), JSON.stringify(lock, null, 2) + "\n");
}

export function addDependency(dir: string, depPathArg: string): LockEntry {
  const { manifest } = findManifest(dir);
  const abs = resolve(dir, depPathArg);
  if (!existsSync(abs)) throw new KryptonError(`Dependency path '${abs}' does not exist`, 1, 1, "KRY2006");
  const depManifest = parseManifest(readFileSync(join(abs, "krypton.toml"), "utf8"), join(abs, "krypton.toml"));
  if (!depManifest.name) throw new KryptonError(`Dependency at '${abs}' has no package name`, 1, 1, "KRY2006");
  // Record the path as given (relative paths stay relative).
  manifest.dependencies.set(depManifest.name, { path: depPathArg });
  writeFileSync(join(dir, "krypton.toml"), formatManifest(manifest));
  const entries = buildLock(dir, manifest);
  writeLock(dir, entries);
  return entries.find((e) => e.name === depManifest.name)!;
}

export function removeDependency(dir: string, name: string): void {
  const { manifest } = findManifest(dir);
  if (!manifest.dependencies.delete(name)) {
    throw new KryptonError(`No dependency named '${name}' in krypton.toml`, 1, 1, "KRY2006");
  }
  writeFileSync(join(dir, "krypton.toml"), formatManifest(manifest));
  writeLock(dir, buildLock(dir, manifest));
}

export function updateLockfile(dir: string): LockEntry[] {
  const { manifest } = findManifest(dir);
  const entries = buildLock(dir, manifest);
  writeLock(dir, entries);
  return entries;
}

/** Render a thrown package error as `KRYxxxx: message` (dropping the meaningless 1:1 location). */
function auditReason(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const m = /^(KRY\d+) at \d+:\d+: ([\s\S]*)$/.exec(raw);
  return m ? `${m[1]}: ${m[2]}` : raw;
}

export function auditProject(dir: string): string[] {
  const problems: string[] = [];
  let manifest: Manifest;
  try {
    manifest = findManifest(dir).manifest;
  } catch (e) {
    return [auditReason(e)];
  }
  const expected: LockEntry[] = [];
  for (const name of [...manifest.dependencies.keys()].sort()) {
    const dep = manifest.dependencies.get(name)!;
    const abs = resolve(dir, dep.path);
    if (!existsSync(abs)) {
      problems.push(`KRY2006: dependency '${name}' path does not exist: ${abs}`);
      continue;
    }
    try {
      expected.push({ name, path: dep.path, version: depVersion(dir, dep.path) });
    } catch (e) {
      problems.push(`dependency '${name}': ${auditReason(e)}`);
    }
  }
  const lockPath = join(dir, "krypton.lock");
  if (!existsSync(lockPath)) {
    if (manifest.dependencies.size > 0) problems.push("KRY2006: krypton.lock is missing (run 'krypton update')");
    return problems;
  }
  let actual: LockEntry[];
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { dependencies?: LockEntry[] };
    actual = parsed.dependencies ?? [];
  } catch {
    problems.push("KRY2006: krypton.lock is not valid JSON (run 'krypton update')");
    return problems;
  }
  const byName = new Map(actual.map((e) => [e.name, e]));
  for (const exp of expected) {
    const act = byName.get(exp.name);
    if (!act) problems.push(`KRY2006: lockfile is missing dependency '${exp.name}' (run 'krypton update')`);
    else if (act.path !== exp.path || act.version !== exp.version) {
      problems.push(`KRY2006: lockfile entry for '${exp.name}' is stale (manifest ${exp.path}@${exp.version}, lock ${act.path}@${act.version})`);
    }
  }
  for (const act of actual) {
    if (!manifest.dependencies.has(act.name)) problems.push(`KRY2006: lockfile contains '${act.name}' which is not in krypton.toml (run 'krypton update')`);
  }
  return problems;
}

/** Project-local commands used by the CLI (cwd = project directory). */
export function packageCommand(command: string, args: string[]): void {
  const dir = process.cwd();
  switch (command) {
    case "add": {
      const pathArg = args.find((a) => !a.startsWith("-"));
      if (!pathArg) throw new KryptonError("Usage: krypton add <path-to-package>", 1, 1, "KRY2006");
      const entry = addDependency(dir, pathArg);
      console.log(`Added ${entry.name} ${entry.version} (${entry.path})`);
      return;
    }
    case "remove": {
      const name = args.find((a) => !a.startsWith("-"));
      if (!name) throw new KryptonError("Usage: krypton remove <package-name>", 1, 1, "KRY2006");
      removeDependency(dir, name);
      console.log(`Removed ${name}`);
      return;
    }
    case "update": {
      const entries = updateLockfile(dir);
      console.log(`Lockfile updated (${entries.length} dependencies)`);
      return;
    }
    case "audit": {
      const problems = auditProject(dir);
      if (problems.length > 0) {
        for (const p of problems) console.error(`audit: ${p}`);
        process.exit(1);
      }
      const { manifest } = findManifest(dir);
      console.log(`Krypton audit: ok (${manifest.dependencies.size} dependencies)`);
      return;
    }
  }
}
