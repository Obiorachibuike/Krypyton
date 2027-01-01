// Minimal ambient declarations so the toolchain builds without
// @types/node (the project deliberately keeps zero runtime dependencies).
declare module "node:fs" {
  export function readFileSync(path: string, encoding: string): string;
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(path: string, data: string): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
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
  stdout: { write(data: string): void };
};
declare const Buffer: {
  alloc(size: number): Uint8Array;
};
declare const TextDecoder: new (label?: string, options?: { fatal?: boolean }) => {
  decode(input: Uint8Array): string;
};
declare const __dirname: string;
declare function require(id: string): any;
