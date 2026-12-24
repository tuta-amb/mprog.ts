import assert from "node:assert/strict";
import { readFileSync, symlinkSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const main = 'import {make} from "./make.tmacro" with {type:"macro"};export const n=make();';
const build = (specifier: string) =>
  `import type {Quote} from "mprog.ts/meta";import {value} from ${JSON.stringify(specifier)};export function make():Quote<number>{return quote{~{value}}}`;

for (const [label, maps] of [
  ["no public maps, emitted BOM", { emitBOM: true }],
  ["inline public maps", { inlineSourceMap: true, inlineSources: true }],
  [
    "hosted public maps",
    {
      sourceMap: true,
      declarationMap: true,
      mapRoot: "https://maps.example.invalid/",
      sourceRoot: "https://sources.example.invalid/",
    },
  ],
] as const) {
  test(`native relative extension rewriting retains selected build-helper imports with ${label}`, (t) => {
    const f = diskProject(t);
    const dir = "src/dev#stage";
    f.write(
      `${dir}/number.mts`,
      "export type Num=number;export enum Base{N=39}export let n:number=Base.N;export function next(){return ++n;}",
    );
    f.write(`${dir}/barrel.mts`, 'export {n as current,next} from "./number.mts";');
    f.write(
      `${dir}/value.mts`,
      // Native source-map coordinates exclude the source encoding BOM.
      "\uFEFF" +
        [
          'import type {Num} from "./number.mts";',
          'import {next} from "./number.mts";',
          '/* 🦊 */ import {next as again} from "./number.mjs";',
          'import {current} from "./barrel.mts";',
          "next();again();export const value:Num=current+1;",
        ].join("\r\n"),
    );
    f.write("src/make.tmacro", build("./dev#stage/value.mjs"));
    f.write("src/main.mts", main);
    f.write("settings/base.json", { compilerOptions: maps });
    f.write("tsconfig.json", {
      ...config(["src/main.mts"], { rewriteRelativeImportExtensions: true }),
      extends: "./settings/base.json",
    });
    ok(f.native("--noEmit"));
    const run = (file: string, name: string) =>
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `import {${name}} from ${JSON.stringify(pathToFileURL(file).href)};console.log(${name});`,
        ),
      ).trim();
    if (label.startsWith("no public")) {
      // Stock TypeScript removes the type-only import and rewrites the
      // others. Execute the actual native products as an independent oracle.
      ok(f.native("--outDir", f.path("stock")));
      const helper = f.path("stock/dev#stage/value.mjs");
      const native = readFileSync(helper, "utf8");
      assert.ok(native.startsWith("\uFEFF"));
      assert.doesNotMatch(native, /number\.mts|import type/u);
      assert.equal(run(helper, "value"), "42");
    }
    ok(f.mprog("build", "-p", f.cfg));
    assert.equal(run(f.path("out/main.mjs"), "n"), "42");
    const products = Object.keys(tree(f.path("out"))).sort();
    assert.deepEqual(products, [
      ".mprog-owner",
      "main.d.mts",
      ...("declarationMap" in maps ? ["main.d.mts.map"] : []),
      "main.mjs",
      ...("sourceMap" in maps ? ["main.mjs.map"] : []),
    ]);
    const output = readFileSync(f.path("out/main.mjs"), "utf8");
    assert.equal(output.startsWith("\uFEFF"), "emitBOM" in maps);
    if ("inlineSourceMap" in maps) {
      assert.match(output, /sourceMappingURL=data:application\/json/u);
    } else if ("sourceMap" in maps) {
      assert.match(output, /sourceMappingURL=https:\/\/maps\.example\.invalid\//u);
    } else {
      assert.doesNotMatch(output, /sourceMappingURL/u);
    }
  });
}

test("a rewritten transitive helper import retains the original typed package scope before initialization", (t) => {
  const f = diskProject(t);
  f.write("src/real/library/start.mts", 'export {value} from "./edge.mts";');
  f.write("src/real/library/edge.mts", 'import {n} from "edition";export const value=n;');
  for (const [side, n] of [
    ["real", 13],
    ["view", 42],
  ] as const) {
    const pkg = `src/${side}/node_modules/edition`;
    f.write(`${pkg}/package.json`, {
      name: "edition",
      type: "module",
      exports: {
        types: "./index.d.ts",
        development: "./dev.mjs",
        import: "./index.mjs",
      },
    });
    f.write(`${pkg}/index.d.ts`, "export declare const n:number;");
    f.write(`${pkg}/index.mjs`, `console.log("edition initialized");export const n=${n};`);
    f.write(`${pkg}/dev.mjs`, `console.log("development initialized");export const n=${n + 1};`);
  }
  symlinkSync(f.path("src/real/library"), f.path("src/view/library"), "junction");
  f.write(
    "src/early.mts",
    'declare const console:{log(s:string):void};console.log("earlier initialized");export {};',
  );
  f.write("src/main.mts", main);
  f.write("src/make.tmacro", 'import "./early.mjs";' + build("./view/library/start.mjs"));
  const options = { rewriteRelativeImportExtensions: true };
  f.write(
    "tsconfig.json",
    config(["src/main.mts"], {
      ...options,
      paths: { edition: ["./src/real/node_modules/edition/index.d.ts"] },
    }),
  );
  ok(f.native("--noEmit"));
  assert.equal(
    ok(f.mprog("build", "-p", f.cfg)).trim(),
    "earlier initialized\nedition initialized",
  );
  const previous = [tree(f.path("out")), tree(f.path(".mprog"))];
  function value() {
    const url = pathToFileURL(f.path("out/main.mjs")).href;
    return ok(
      f.node("--input-type=module", "-e", `import {n} from ${JSON.stringify(url)};console.log(n)`),
    ).trim();
  }
  assert.equal(value(), "13");
  f.write("tsconfig.json", config(["src/main.mts"], options));
  ok(f.native("--noEmit"));
  const failure = rejected(f.mprog("build", "-p", f.cfg), /different physical package scopes/u);
  assert.doesNotMatch(failure, /initialized/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], previous);

  // The exact native edge also needs the configured Node import conditions.
  f.write(
    "tsconfig.json",
    config(["src/main.mts"], {
      ...options,
      paths: { edition: ["./src/real/node_modules/edition/index.d.ts"] },
      customConditions: ["development"],
    }),
  );
  ok(f.native("--noEmit"));
  const mismatch = rejected(f.mprog("build", "-p", f.cfg), /conditions do not match/u);
  assert.doesNotMatch(mismatch, /initialized/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], previous);
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  assert.equal(
    ok(f.node("--conditions=development", cli, "build", "-p", f.cfg)).trim(),
    "earlier initialized\ndevelopment initialized",
  );
  assert.equal(value(), "14");

  // Match the lexical Native TS and Node module identities instead.
  f.write("tsconfig.json", config(["src/main.mts"], { ...options, preserveSymlinks: true }));
  ok(f.native("--noEmit"));
  assert.equal(
    ok(f.node("--preserve-symlinks", cli, "build", "-p", f.cfg)).trim(),
    "earlier initialized\nedition initialized",
  );
  assert.equal(value(), "42");
});

test("native .ts and .tsx rewrites cannot collapse two distinct checked helper imports", (t) => {
  const f = diskProject(t);
  f.write("src/same.ts", "export const n=13;");
  f.write("src/same.tsx", "export const n=42;");
  f.write(
    "src/helper.mts",
    [
      'import {n as one} from "./same.ts";',
      'import {n as two} from "./same.tsx";',
      "export const value=one+two;",
    ].join("\n"),
  );
  f.write(
    "src/early.mts",
    'declare const console:{log(s:string):void};console.log("earlier initialized");export {};',
  );
  f.write("src/make.tmacro", 'import "./early.mjs";' + build("./helper.mjs"));
  f.write("src/main.mts", main);
  // Native check admits both owners. The selected native JS for helper.mts
  // names ./same.js twice, but the executable helper must not merge them.
  f.write(
    "tsconfig.json",
    config(["src/main.mts"], {
      rewriteRelativeImportExtensions: true,
      jsx: "react-jsx",
      noEmit: true,
    }),
  );
  ok(f.native("--noEmit"));
  const rejectedBuild = rejected(f.mprog("check", "-p", f.cfg), /ambiguous native ordinary edge/u);
  assert.doesNotMatch(rejectedBuild, /initialized/u);
});
