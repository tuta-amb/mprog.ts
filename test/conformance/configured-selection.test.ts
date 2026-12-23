import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { config, diskProject, ok, rejected } from "../support/configured-project.ts";

test("explicit check uses native inherited options and all roots; expand displays only a participating source", (t) => {
  const f = diskProject(t);
  const source = "export const answer = 42;\r\n";
  const entry = f.write("src/main.ts", source);
  const other = f.write("src/unrelated.ts", 'const bad: never = "excluded";');
  f.write("src/second.ts", 'export const n: number = "wrong";');
  f.write("base/options.json", {
    compilerOptions: { target: "es2022", module: "nodenext", strict: true, noEmit: true },
  });
  f.write("tsconfig.json", {
    extends: "./base/options.json",
    files: ["src/main.ts", "src/second.ts"],
    include: [],
  });
  assert.match(rejected(f.mprog("check", "-p", f.root), /TS2322/u), /second\.ts/u);
  f.write("src/second.ts", "export const n = 2;");
  ok(f.mprog("check", "--project", f.cfg));
  assert.equal(ok(f.mprog("expand", entry, "-p", f.root)), source);
  rejected(
    f.mprog("expand", other, "-p", f.cfg),
    /not (?:owned by|in|part of)|does not (?:include|own)/iu,
  );
  assert.equal(readFileSync(entry, "utf8"), source);
  assert.equal(existsSync(f.path("out")), false);
});

test("unsafe noCheck and build-mode project configurations are rejected before output", (t) => {
  const f = diskProject(t);
  f.write("src/unsafe.ts", 'export const n: number = "wrong";');
  for (const option of ["noCheck", "composite", "incremental"]) {
    f.write("tsconfig.json", config(["src/unsafe.ts"], { [option]: true }));
    rejected(f.mprog("build", "-p", f.cfg), new RegExp(option, "iu"));
    assert.equal(existsSync(f.path("out")), false);
  }
  f.write("lib/tsconfig.json", { compilerOptions: { composite: true }, files: ["one.ts"] });
  f.write("lib/one.ts", "export const x = 1;");
  f.write("tsconfig.json", { files: [], references: [{ path: "./lib" }] });
  rejected(f.mprog("check", "-p", f.cfg), /project reference|solution/iu);
});

test("the canonical project rejects an unmarked package macro even through an extensionless re-export", (t) => {
  const f = diskProject(t);
  f.write("node_modules/makers/package.json", {
    name: "makers",
    version: "1.0.0",
    type: "module",
    exports: { "./thing": "./thing.tmacro" },
  });
  f.write(
    "node_modules/makers/thing.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function thing():Quote<number>{return quote {1};}',
  );
  f.write("src/main.ts", 'export {thing} from "makers/thing";');
  f.write("tsconfig.json", config(["src/main.ts"]));
  ok(f.native("--noEmit"));
  rejected(f.mprog("check", "-p", f.cfg), /compile.only|with \{ type: "macro"/iu);
  f.write("node_modules/makers/thing.ts", "export function thing(){return 1;}");
  f.write("node_modules/makers/package.json", {
    name: "makers",
    version: "1.0.0",
    type: "module",
    exports: { "./thing": "./thing.ts" },
  });
  ok(f.mprog("check", "-p", f.cfg));
});

test("unselected build roots are natively checked but cannot inject an ambient type into the application", (t) => {
  const f = diskProject(t);
  f.write(
    "src/build/globals.ts",
    "export {}; declare global { interface Array<T> { slice(start:0):'changed' } }",
  );
  f.write("src/build/api.ts", 'import "./globals.js"; export const seed=1;');
  f.write(
    "src/unused.tmacro",
    'import {seed} from "./build/api.js"; import type {Quote} from "mprog.ts/meta"; export function one():Quote<number>{return quote {~{seed}};}',
  );
  f.write("src/app.ts", "export const name:unknown=[1].slice(0);");
  f.write("tsconfig.json", config(["src/app.ts", "src/unused.tmacro"]));
  ok(f.native("--noEmit"));
  rejected(f.mprog("check", "-p", f.cfg), /globals\.ts.+ambient/iu);
  f.write("tsconfig.json", config(["src/app.ts", "src/unused.tmacro", "src/build/globals.ts"]));
  ok(f.mprog("check", "-p", f.cfg));
  f.write(
    "src/unused.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function one():Quote<number>{const x:number="wrong";return quote {1};}',
  );
  rejected(f.mprog("check", "-p", f.cfg), /TS2322/u);
});

test("an authored macro-only project checks actual definitions without manufacturing an empty config", (t) => {
  const f = diskProject(t);
  f.write(
    "src/solo.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function one():Quote<number>{return quote {1};}',
  );
  f.write("tsconfig.json", config(["src/solo.tmacro"]));
  ok(f.mprog("check", "-p", f.cfg));
  assert.equal(existsSync(f.path("out")), false);
  f.write("tsconfig.json", config([]));
  rejected(f.mprog("check", "-p", f.cfg), /TS18002/u);
});

test("a retained triple-slash declaration target repairs a transitive build-only augmentation", (t) => {
  const f = diskProject(t);
  f.write("src/shape.ts", "export interface Model {base:number}");
  f.write(
    "src/app.ts",
    'import type {Model} from "./shape.js"; const privateKey = (null! as keyof Model); export const value:unknown=privateKey;',
  );
  f.write(
    "src/host/augment.d.ts",
    'import "../shape.js"; declare module "../shape.js" { interface Model {fromHost:string} }',
  );
  f.write("src/host/bridge.ts", '/// <reference path="./augment.d.ts" />\nexport const seed=3;');
  f.write(
    "src/unused.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {seed} from "./host/bridge.js";export function make():Quote<number>{return quote {~{seed}};}',
  );
  const select = (...extra: string[]) =>
    f.write("tsconfig.json", config(["src/app.ts", "src/unused.tmacro", ...extra]));
  select();
  rejected(f.mprog("check", "-p", f.cfg), /augment\.d\.ts.*ambient/u);
  select("src/host/augment.d.ts");
  ok(f.mprog("check", "-p", f.cfg));
});

test("cutting a macro root cannot redirect a retained ordinary module's checker to a different physical .d.ts", (t) => {
  const f = diskProject(t);
  for (const leaf of ["build", "app"]) {
    f.write(`src/${leaf}/node_modules/twin/package.json`, {
      name: "twin",
      version: "1.0.0",
      type: "module",
      exports: { ".": "./index.d.ts" },
    });
    f.write(
      `src/${leaf}/node_modules/twin/index.d.ts`,
      `export type Flag=${leaf === "app" ? "string" : "number"};`,
    );
  }
  f.write(
    "src/build/entry.tmacro",
    'import type {Quote} from "mprog.ts/meta"; import type {Flag} from "twin";export function make():Quote<Flag>{return quote {1};}',
  );
  f.write(
    "src/app/main.ts",
    'import type {Flag} from "twin";const n=null! as Flag; export const v:unknown=n;',
  );
  f.write("tsconfig.json", config(["src/build/entry.tmacro", "src/app/main.ts"]));
  ok(f.native("--noEmit"));
  const message = rejected(f.mprog("check", "-p", f.cfg), /physical|redirect|binding/iu);
  assert.match(message, /app[\\/]main\.ts/u);
  f.write("src/app/node_modules/twin/package.json", {
    name: "twin",
    version: "2.0.0",
    type: "module",
    exports: { ".": "./index.d.ts" },
  });
  ok(f.mprog("check", "-p", f.cfg));
});

test("an aliased config selector cannot accidentally validate a different native relative root", (t) => {
  const f = diskProject(t);
  f.write("physical/settings/tsconfig.json", {
    compilerOptions: { strict: true, noEmit: true, module: "nodenext" },
    files: ["../src/app.ts"],
  });
  f.write("physical/src/app.ts", "export const n:number=1;");
  f.write("logical/src/app.ts", 'export const n:number="wrong";');
  const link = f.path("logical/settings");
  mkdirSync(f.path("logical"), { recursive: true });
  symlinkSync(f.path("physical/settings"), link, process.platform === "win32" ? "junction" : "dir");
  ok(f.mprog("check", "-p", f.path("physical/settings")));
  const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")));
  assert.match(f.node(tsc, "-p", link, "--pretty", "false").stdout, /TS2322/u);
  rejected(f.mprog("check", "-p", link), /TS2322/u);
});

test("a build-only edge cannot change the order of two otherwise retained overload declarations", (t) => {
  const f = diskProject(t);
  for (const name of ["a", "b"]) {
    f.write(
      `src/${name}.ts`,
      `export const n=1; declare global {interface Array<T> {slice(start:0):"${name}";}}`,
    );
  }
  f.write(
    "src/unused.tmacro",
    'import type {Quote} from "mprog.ts/meta"; import {n} from "./b.js"; export function one():Quote<number>{return quote {~{n}};}',
  );
  f.write("src/app.ts", "export const v:unknown=[1].slice(0);");
  f.write("tsconfig.json", config(["src/unused.tmacro", "src/app.ts", "src/a.ts", "src/b.ts"]));
  ok(f.native("--noEmit"));
  rejected(f.mprog("check", "-p", f.cfg), /reorder.+ambient|overload/u);
  f.write("src/app.ts", 'import "./b.js"; import "./a.js"; export const v:unknown=[1].slice(0);');
  ok(f.mprog("check", "-p", f.cfg));
});

test("an authored declaration cannot smuggle compiler-owned mapper supplements into native publication", (t) => {
  const f = diskProject(t);
  f.write(
    "src/only.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function one():Quote<number>{return quote {1};}',
  );
  f.write(
    "src/contract.d.ts",
    'import type {one} from "./only.tmacro"; export type T=ReturnType<typeof one>;',
  );
  f.write("src/main.ts", 'import type {T} from "./contract.js"; export const n:T=1;');
  f.write("tsconfig.json", config(["src/main.ts"]));
  ok(f.native("--noEmit"));
  rejected(f.mprog("build", "-p", f.cfg), /standalone|compile-only|macro-owned/u);
  assert.equal(existsSync(f.path("out")), false);
});
