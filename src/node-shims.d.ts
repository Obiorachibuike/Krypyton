// Minimal ambient declarations so the toolchain builds without
// @types/node (the project deliberately keeps zero runtime dependencies).
declare module "node:fs" {
  export function readFileSync(path: string, encoding: string): string;
  export function writeFileSync(path: string, data: string): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
}
declare module "node:child_process" {
  export function spawnSync(
    command: string,
    args?: string[],
    options?: { stdio?: string; encoding?: string },
  ): { status: number | null; error?: Error };
}
declare module "node:path" {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  export function dirname(path: string): string;
  export function basename(path: string): string;
}
declare const process: {
  argv: string[];
  exit(code?: number): never;
  exitCode?: number;
  cwd(): string;
  env: Record<string, string | undefined>;
};
declare const __dirname: string;
declare function require(id: string): any;
