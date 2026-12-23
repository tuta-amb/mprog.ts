import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, symlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { createFileSystemLayer } from "typescript/fs";
import { API } from "typescript/sync";
import { projectInputMask } from "../src/project-input-mask.ts";
import { publishProjectOutputs, readProjectOwnership } from "../src/project-publication.ts";
import { type DiskProject, diskProject } from "./support/configured-project.ts";

function view(f: DiskProject, owned: readonly string[]) {
  const mask = projectInputMask(owned);
  using api = new API({ cwd: f.elsewhere, fs: mask.fs });
  const preliminary = api.parseConfigFile(f.cfg);
  using s = api.createSnapshot({
    openProjects: [f.cfg],
    ensurePrograms: true,
    fileSystem: createFileSystemLayer([], { removedPaths: mask.forRoots(preliminary.fileNames) }),
  });
  const p = s.getConfiguredProject(f.cfg);
  assert.ok(p);
  return {
    roots: p.parsedCommandLine.fileNames.map((n) => relative(f.root, n)).sort(),
    errors: [...p.program.getProgramDiagnostics(), ...p.program.getSemanticDiagnostics()].map(
      (d) => [d.code, d.text],
    ),
  };
}
function bindDir(source: string, link: string) {
  symlinkSync(source, link, process.platform === "win32" ? "junction" : "dir");
}
test("native current roots: a glob excludes managed declarations through a directory alias, explicit files retain native TS6053", async (t) => {
  const f = diskProject(t);
  const src = f.write("main.ts", "let current:StillHere; let obsolete:Yesterday;");
  const choose = (explicit: boolean) =>
    f.write("tsconfig.json", {
      compilerOptions: { module: "nodenext", types: [], noEmit: true },
      ...(explicit
        ? { files: ["main.ts", "link/private.d.ts", "link/current.d.ts"] }
        : { include: ["main.ts", "link/*.ts"] }),
    });
  choose(false);
  await publishProjectOutputs(readProjectOwnership(f.cfg), {
    outDir: f.path("dist"),
    files: [[f.path("dist/private.d.ts"), "declare type Yesterday=number;"]],
    inputs: [src],
    mode: "full",
    revalidate() {},
  });
  f.write("dist/current.d.ts", "declare type StillHere=string;");
  bindDir(f.path("dist"), f.path("link"));
  for (const explicit of [false, true]) {
    choose(explicit);
    const owned = readProjectOwnership(f.cfg);
    assert.deepEqual(view(f, []).errors, [], "unmasked control admits yesterday's declaration");
    const masked = view(f, owned.removedPaths);
    renameSync(f.path("dist/private.d.ts"), f.path("saved"));
    try {
      assert.deepEqual(
        masked,
        view(f, []),
        "roots and diagnostics match a physically clean output",
      );
    } finally {
      renameSync(f.path("saved"), f.path("dist/private.d.ts"));
    }
    assert.equal(
      masked.errors.some(([code]) => code === 6053),
      explicit,
    );
    assert.equal(
      masked.errors.some(([code, text]) => code === 2304 && String(text).includes("Yesterday")),
      true,
    );
  }
});
test("native lookup: a managed package.json reached through an aliased dependency cannot authorize a subpath", async (t) => {
  const f = diskProject(t);
  const src = f.write(
    "main.mts",
    'import type { Value } from "aliased-package/entry"; export const value:Value=1;',
  );
  f.write("tsconfig.json", {
    compilerOptions: { strict: true, module: "nodenext", types: [], noEmit: true },
    files: ["main.mts"],
  });
  const manifest = {
    name: "aliased-package",
    type: "module",
    exports: { "./entry": { types: "./external.d.ts", default: "./external.js" } },
  };
  await publishProjectOutputs(readProjectOwnership(f.cfg), {
    outDir: f.path("dist"),
    mode: "full",
    files: [[f.path("dist/package.json"), JSON.stringify(manifest)]],
    inputs: [f.cfg, src],
    revalidate() {},
  });
  f.write("dist/external.d.ts", "export type Value=1;");
  const alias = f.path("node_modules/aliased-package");
  mkdirSync(dirname(alias), { recursive: true });
  bindDir(f.path("dist"), alias);
  const owned = readProjectOwnership(f.cfg);
  assert.deepEqual(view(f, []).errors, [], "unmasked control relies on the previous export map");
  const masked = view(f, owned.removedPaths);
  assert.ok(masked.errors.some(([code]) => code === 2307));
  renameSync(f.path("dist/package.json"), f.path("saved"));
  try {
    assert.deepEqual(masked, view(f, []));
  } finally {
    renameSync(f.path("saved"), f.path("dist/package.json"));
  }
  assert.equal(readFileSync(join(alias, "external.d.ts"), "utf8"), "export type Value=1;");
});
