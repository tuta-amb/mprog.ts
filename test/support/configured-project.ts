// Disk projects only. The closed {entry, files} compiler fixture is deliberately separate.
import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { API, type Project } from "typescript/sync";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(repo, "dist", "cli.js");
const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")));

export const options = {
  strict: true,
  target: "es2022",
  module: "nodenext",
  types: [],
  lib: ["es2022"],
  rootDir: "src",
  outDir: "out",
  declaration: true,
};
export const mapper = { contentMappers: [{ package: "mprog.ts", extensions: [".tmacro"] }] };
export function config(files: string[], overrides: object = {}) {
  return { compilerOptions: { ...options, ...overrides }, files, include: [], ...mapper };
}
export function put(path: string, content: string | object): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}
function run(cwd: string, args: string[]) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, "child terminated before reporting a result");
  return result;
}
export function ok(result: SpawnSyncReturns<string>): string {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}
export function rejected(result: SpawnSyncReturns<string>, reason: RegExp): string {
  const message = result.stdout + result.stderr;
  assert.notEqual(result.status, 0, "the configured project unexpectedly passed");
  assert.doesNotMatch(
    message,
    /Unknown option: -p|Expected exactly one entry file|Specify a \.ts entry file/u,
  );
  assert.match(message, reason);
  return message;
}
export function diskProject(t: TestContext) {
  const work = mkdtempSync(join(tmpdir(), "mprog configured "));
  const root = join(work, "consumer 🦊");
  const elsewhere = join(work, "unrelated cwd");
  mkdirSync(elsewhere);
  t.after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const path = (file: string) => join(root, file);
  const write = (file: string, text: string | object) => put(path(file), text);
  const cfg = path("tsconfig.json");
  write("package.json", { name: "fixture-consumer", private: true, type: "module" });
  function mountMapper() {
    const installed = path("node_modules/mprog.ts");
    if (!existsSync(installed)) {
      mkdirSync(dirname(installed), { recursive: true });
      symlinkSync(repo, installed, process.platform === "win32" ? "junction" : "dir");
    }
  }
  mountMapper(); // The clean-install/pack suite tests mprog's own packaging.
  return {
    work,
    root,
    elsewhere,
    path,
    write,
    cfg,
    mountMapper,
    mprog: (...args: string[]) => run(elsewhere, [cli, ...args]),
    native: (...args: string[]) =>
      run(elsewhere, [tsc, "-p", cfg, "--runExternalCode", "--pretty", "false", ...args]),
    node: (...args: string[]) => run(elsewhere, args),
  };
}
export type DiskProject = ReturnType<typeof diskProject>;

/** Real configured checker, respecting imports, mapped files and the caller's package scope. */
export function inspect<T>(f: DiskProject, read: (project: Project) => T): T {
  const api = new API({ cwd: f.elsewhere, runExternalCode: true });
  try {
    const s = api.createSnapshot({ openProjects: [f.cfg], ensurePrograms: true });
    try {
      const p = s.getConfiguredProject(f.cfg);
      assert.ok(p);
      return read(p);
    } finally {
      s.dispose();
    }
  } finally {
    api.close();
  }
}

/** Inventory the *output*, never use this walker to discover TypeScript inputs. */
export function tree(root: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  function visit(prefix: string) {
    for (const file of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const key = prefix ? `${prefix}/${file.name}` : file.name;
      if (file.isDirectory()) {
        visit(key);
      } else {
        files[key] = readFileSync(join(root, key));
      }
    }
  }
  if (existsSync(root)) {
    visit("");
  }
  return files;
}

export function installTarball(f: DiskProject, library: string) {
  const npm = [
    process.env.npm_execpath,
    join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
  ].find((p): p is string => !!p && existsSync(p));
  assert.ok(npm, "the pinned npm CLI is needed to test a real library tarball");
  const output = ok(
    run(library, [
      npm,
      "pack",
      "--json",
      "--offline",
      "--ignore-scripts",
      "--pack-destination",
      f.work,
    ]),
  );
  const [packed] = JSON.parse(output) as { filename: string }[];
  assert.ok(packed);
  ok(
    run(f.root, [
      npm,
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-package-lock",
      join(f.work, packed.filename),
    ]),
  );
  f.mountMapper(); // npm may remove the test-only SDK link while installing the tarball.
}
