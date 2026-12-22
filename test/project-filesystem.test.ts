import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { createFileSystemWithLib } from "typescript/fs";
import { API, ModuleKind, ModuleResolutionKind, ScriptTarget } from "typescript/sync";
import { createProjectFileSystem } from "../src/project-filesystem.ts";

test("the native compiler sees its libs through a directory alias, but not unrelated host files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mprog lib alias "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const selected = Object.values(createFileSystemWithLib([]).symlinks ?? {}).find(
    (link) => link.host && isAbsolute(link.target),
  );
  assert.ok(selected, "the installed native compiler has a host library directory");

  const alias = join(directory, "SDK alias");
  await symlink(selected.target, alias, "junction");
  await writeFile(join(directory, "host-only.ts"), "export const secret = 1;");
  const entry = join(directory, "main.ts");
  const source = [
    'export { secret } from "./host-only.js" with { type: "macro" };',
    "export const result: Promise<Set<number>> = Promise.resolve(new Set([1]));",
  ].join("\n");
  const fileSystem = createProjectFileSystem([[entry, source]], alias);
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem,
    createPrograms: [
      {
        rootFiles: [entry],
        compilerOptions: {
          strict: true,
          target: ScriptTarget.ES2022,
          module: ModuleKind.ESNext,
          moduleResolution: ModuleResolutionKind.Bundler,
          types: [],
        },
      },
    ],
  });
  const { program } = snapshot.getProjects()[0];
  assert.deepEqual(
    program.getGlobalDiagnostics().map((d) => d.code),
    [],
  );
  assert.deepEqual(
    program.getSemanticDiagnostics().map((d) => d.code),
    [2307],
  );
});

test("embedded TypeScript library mounts are not treated as OS paths", () => {
  const options = { defaultLibraryPath: "bundled:///libs" };
  assert.deepEqual(
    createProjectFileSystem([], options.defaultLibraryPath),
    createFileSystemWithLib([], options),
  );
});

test("when a library path cannot be canonicalized the original TypeScript mount is preserved", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mprog absent lib "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const missing = join(directory, "unavailable library");
  assert.deepEqual(
    createProjectFileSystem([], missing),
    createFileSystemWithLib([], { defaultLibraryPath: missing }),
  );
});
