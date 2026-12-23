import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { config, diskProject, inspect, ok, rejected, tree } from "../support/configured-project.ts";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
function project(t: TestContext) {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.mts"], { customConditions: ["development"] }));
  f.write("node_modules/branch/package.json", {
    name: "branch",
    version: "1.0.0",
    type: "module",
    exports: {
      ".": {
        development: { types: "./dev.d.ts", import: "./dev.mjs" },
        types: "./prod.d.ts",
        import: "./prod.mjs",
      },
    },
  });
  for (const [file, value] of [
    ["dev", 42],
    ["prod", 13],
  ] as const) {
    f.write(`node_modules/branch/${file}.d.ts`, `export declare function value():${value};`);
    f.write(`node_modules/branch/${file}.mjs`, `export function value(){return ${value};}`);
  }
  f.write(
    "src/make.tmacro",
    'import type {Quote} from "mprog.ts/meta"; import {value} from "branch"; export function choose(on:boolean):Quote<42>{const linked=quote {value()}; return on?linked:quote {42};}',
  );
  const use = (on: boolean) =>
    f.write(
      "src/app.mts",
      `import {choose} from "./make.tmacro" with {type:"macro"}; export const answer:42=choose(${on});`,
    );
  const result = (...flags: string[]) =>
    ok(
      f.node(
        ...flags,
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(pathToFileURL(f.path("out/app.mjs")).href)})).answer)`,
      ),
    ).trim();
  return { f, use, result };
}

test("a transported named ESM value cannot borrow development's literal type for production's different implementation", (t) => {
  const { f, use, result } = project(t);
  use(true);
  ok(f.native("--noEmit"));
  ok(f.node("--conditions=development", cli, "build", "-p", f.cfg));
  assert.equal(result("--conditions=development"), "42");
  const before = tree(f.path("out"));
  const bad = f.mprog("build", "-p", f.cfg);
  if (bad.status === 0) {
    assert.fail(
      `published 42-typed quote executes as ${result()} under the build's actual Node profile`,
    );
  }
  rejected(bad, /condition/u);
  assert.deepEqual(tree(f.path("out")), before);
});

test("a quoted package link that was discarded has no runtime-condition obligation", (t) => {
  const { f, use, result } = project(t);
  use(false);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(result(), "42");
  assert.doesNotMatch(tree(f.path("out"))["app.mjs"].toString(), /from ["']branch["']/u);
});

test("a normally resolved @types package may describe the transported bare executable without sharing its physical package", (t) => {
  const { f, use, result } = project(t);
  use(true);
  f.write("tsconfig.json", config(["src/app.mts"]));
  f.write("node_modules/branch/package.json", {
    name: "branch",
    type: "module",
    exports: "./current.mjs",
  });
  f.write("node_modules/branch/current.mjs", "export function value(){return 42;}");
  f.write("node_modules/@types/branch/package.json", {
    name: "@types/branch",
    type: "module",
    types: "./index.d.ts",
  });
  const declaration = f.write(
    "node_modules/@types/branch/index.d.ts",
    "export declare function value():42;",
  );
  ok(f.native("--noEmit"));
  inspect(f, (p) => {
    const supplement = p.program.getSourceFile(f.path("src/make.tmacro"))
      ?.supplementalSourceFileNames?.[0];
    assert.ok(supplement);
    const ref = p.program
      .getSourceFile(supplement)
      ?.imports.find((n) => ts.isStringLiteral(n) && n.text === "branch");
    assert.ok(ref && ts.isStringLiteral(ref));
    const selected = p.program.getResolvedModuleFromModuleSpecifier(ref)?.resolvedFileName;
    assert.ok(selected);
    assert.equal(realpathSync.native(selected), realpathSync.native(declaration));
  });
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(result(), "42");
});
