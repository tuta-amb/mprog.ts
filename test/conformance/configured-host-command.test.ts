import assert from "node:assert/strict";
import { symlinkSync, unlinkSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

test("configured CLI loads an ordinary compile-time package once under its import condition without putting it in application output", (t) => {
  const f = diskProject(t);
  f.write("node_modules/compile-counter/package.json", {
    name: "compile-counter",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./types.d.ts", import: "./counter.mjs", require: "./wrong.cjs" } },
  });
  f.write(
    "node_modules/compile-counter/types.d.ts",
    "export declare let current:number; export declare function next():void;",
  );
  f.write(
    "node_modules/compile-counter/counter.mjs",
    'console.log("host-counter-init"); export let current=40; export function next(){current++;}',
  );
  f.write("node_modules/compile-counter/wrong.cjs", 'throw new Error("wrong runtime condition");');
  f.write(
    "src/build.tmacro",
    'import type {Quote} from "mprog.ts/meta"; import {next,current} from "compile-counter"; export function read():Quote<number>{next(); const n=current; return quote{~{n}};}',
  );
  f.write(
    "src/app.ts",
    'import {read} from "./build.tmacro" with {type:"macro"}; const current=-99;export const values=[read(),read(),current];',
  );
  f.write("tsconfig.json", config(["src/app.ts"]));
  const stdout = ok(f.mprog("build", "-p", f.cfg));
  assert.equal(stdout.split("host-counter-init").length - 1, 1);
  const products = tree(f.path("out"));
  assert.deepEqual(Object.keys(products).sort(), [".mprog-owner", "app.d.ts", "app.js"]);
  assert.doesNotMatch(
    products["app.js"].toString(),
    /compile-counter|build\.tmacro|host-counter-init/u,
  );
  const url = pathToFileURL(f.path("out/app.js")).href;
  assert.deepEqual(
    JSON.parse(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `console.log(JSON.stringify((await import(${JSON.stringify(url)})).values))`,
        ),
      ),
    ),
    [41, 42, -99],
  );
});

test("a typed package junction must belong to the same physical helper before evaluation", (t) => {
  const f = diskProject(t);
  const pkg = "node_modules/compile-scope";
  for (const dir of [pkg, "node_modules/other"]) {
    f.write(`${dir}/package.json`, {
      name: "compile-scope",
      type: "module",
      version: "1.0.0",
      exports: { types: "./types.d.ts", import: "./index.mjs" },
    });
    f.write(`${dir}/types.d.ts`, "export declare const value:number;");
    f.write(`${dir}/index.mjs`, 'console.log("scope initializer");export const value=42;');
  }
  f.write(
    "src/build.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {value} from "compile-scope";export function read():Quote<number>{return quote{~{value}}}',
  );
  f.write(
    "src/app.ts",
    'import {read} from "./build.tmacro" with {type:"macro"};export const value=read();',
  );
  const link = f.path("node_modules/typed");
  symlinkSync(f.path(pkg), link, "junction");
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], {
      paths: { "compile-scope": ["./node_modules/typed/types.d.ts"] },
    }),
  );
  ok(f.native("--noEmit"));
  assert.equal(ok(f.mprog("build", "-p", f.cfg)).trim(), "scope initializer");
  const previous = tree(f.path("out"));
  unlinkSync(link);
  symlinkSync(f.path("node_modules/other"), link, "junction");
  ok(f.native("--noEmit"));
  const result = f.mprog("build", "-p", f.cfg);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /different physical package scopes/u);
  assert.doesNotMatch(result.stdout + result.stderr, /scope initializer/u);
  assert.deepEqual(tree(f.path("out")), previous);
});

test("a local helper and its transitively linked dependency run checked emit through a same-package junction", (t) => {
  const f = diskProject(t);
  f.write(
    "src/real/dep.ts",
    "export enum Base{Start=39}let n:number=Base.Start;export function next(){return ++n}",
  );
  f.write(
    "src/real/helper.ts",
    'import {next} from "./dep.js";import {next as again} from "././dep.js";export enum Add{Value=1}next();export const value=again()+Add.Value;',
  );
  symlinkSync(f.path("src/real"), f.path("src/alias"), "junction");
  f.write(
    "src/build.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {value} from "./alias/helper.js";export function read():Quote<number>{return quote{~{value}}}',
  );
  f.write(
    "src/app.ts",
    'import {read} from "./build.tmacro" with {type:"macro"};export const result=read();',
  );
  f.write("tsconfig.json", config(["src/app.ts"]));
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(Object.keys(tree(f.path("out"))).sort(), [".mprog-owner", "app.d.ts", "app.js"]);
  const url = pathToFileURL(f.path("out/app.js")).href;
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(url)})).result)`,
      ),
    ).trim(),
    "42",
  );
});

test("the configured CLI preserves separate native module instances when Node preserves symlinks", (t) => {
  const f = diskProject(t);
  f.write(
    "src/real/counter.ts",
    "export enum Step{One=1}let n=0;export function take(){return n+=Step.One}",
  );
  symlinkSync(f.path("src/real"), f.path("src/alias"), "junction");
  f.write(
    "src/build.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {take as first} from "./real/counter.js";import {take as second} from "./alias/counter.js";export function read():Quote<string>{const result=[first(),second()].join(":");return quote{~{result}}}',
  );
  f.write(
    "src/app.ts",
    'import {read} from "./build.tmacro" with {type:"macro"};export const result=read();',
  );
  f.write("tsconfig.json", config(["src/app.ts"], { preserveSymlinks: true }));
  ok(f.native("--noEmit"));
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  ok(f.node("--preserve-symlinks", cli, "build", "-p", f.cfg));
  const url = pathToFileURL(f.path("out/app.js")).href;
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(url)})).result)`,
      ),
    ).trim(),
    "1:1",
  );
});

test("empty and NUL-containing package export names survive native linking and planner replay", (t) => {
  const f = diskProject(t);
  const nul = JSON.stringify("n\0m");
  const names = `"" as left, ${nul} as right`;
  const pkg = "node_modules/numeric-pair";
  f.write(`${pkg}/package.json`, {
    name: "numeric-pair",
    type: "module",
    exports: { types: "./types.d.mts", import: "./pair.mjs" },
  });
  const bindings = `export {a as "", b as ${nul}};`;
  f.write(`${pkg}/types.d.mts`, "declare const a: number, b: number;" + bindings);
  const sentinel = 'console.log("pair initialized");';
  const entry = f.write(`${pkg}/pair.mjs`, sentinel + "const a=19,b=23;" + bindings);
  f.write(
    "src/build.tmacro",
    `import type {Quote} from "mprog.ts/meta";import {${names}} from "numeric-pair";` +
      "export function read():Quote<number>{const n=left+right;return quote{~{n}}}",
  );
  f.write(
    "src/app.mts",
    'import {read} from "./build.tmacro" with {type:"macro"};export const n=read();',
  );
  f.write("tsconfig.json", config(["src/app.mts"]));
  ok(f.native("--noEmit"));
  const run = (script: string) => ok(f.node("--input-type=module", "-e", script)).trim();
  assert.equal(
    run(
      `import {${names}} from ${JSON.stringify(pathToFileURL(entry).href)};console.log(left+right);`,
    ),
    "pair initialized\n42",
  );
  assert.equal(ok(f.mprog("build", "-p", f.cfg)).trim(), "pair initialized");
  const url = pathToFileURL(f.path("out/app.mjs")).href;
  assert.equal(run(`import {n} from ${JSON.stringify(url)};console.log(n);`), "42");

  // The native namespace must actually provide each name. A stale declaration
  // is not evidence, even for an unusual string; failure must precede effects.
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  f.write(`${pkg}/pair.mjs`, sentinel + 'const a=19;export {a as ""};');
  const missing = rejected(f.mprog("build", "-p", f.cfg), /no unambiguous named ESM export/u);
  assert.ok(missing.includes(nul));
  assert.doesNotMatch(missing, /pair initialized/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});
