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

test("the canonical receipt never changes native config-relative resolution", async (t) => {
  const f = diskProject(t);
  const real = f.write("physical/project/tsconfig.json", {
    extends: "../base.json",
    files: ["main.ts"],
  });
  f.write("physical/base.json", { compilerOptions: { strict: false, types: [], noEmit: true } });
  f.write("physical/project/main.ts", "export function id(x){return x}");
  f.write("lexical/base.json", { compilerOptions: { strict: true, types: [], noEmit: true } });
  bindDir(f.path("physical/project"), f.path("lexical/project"));
  const alias = f.path("lexical/project/tsconfig.json");
  function codes(config: string) {
    using api = new API({ cwd: f.elsewhere });
    using s = api.createSnapshot({ openProjects: [config], ensurePrograms: true });
    const p = s.getConfiguredProject(config);
    assert.ok(p);
    return p.program.getSemanticDiagnostics().map((d) => d.code);
  }
  assert.deepEqual(codes(real), []);
  assert.deepEqual(codes(alias), [7006], "native alias really does use a different inherited base");
  const physical = readProjectOwnership(real);
  await publishProjectOutputs(physical, {
    outDir: f.path("physical/project/out"),
    files: [[f.path("physical/project/out/value.js"), "1"]],
    inputs: [real],
    mode: "full",
    revalidate() {},
  });
  const initial = readProjectOwnership(real);
  const contextual = readProjectOwnership(alias);
  assert.deepEqual(codes(contextual.config), [7006]);
  assert.equal(
    contextual.record,
    initial.record,
    "validation finds the canonical selected config's last generation",
  );
  assert.deepEqual(contextual.removedPaths, initial.removedPaths);
  await assert.rejects(
    publishProjectOutputs(contextual, {
      outDir: f.path("lexical/project/out"),
      files: [],
      inputs: [alias],
      mode: "full",
      revalidate() {
        assert.fail("must reject before revalidation");
      },
    }),
    /alias|symbolic|symlink/iu,
  );
  assert.equal(readFileSync(f.path("physical/project/out/value.js"), "utf8"), "1");
});
