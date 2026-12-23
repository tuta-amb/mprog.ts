import assert from "node:assert/strict";
import { test } from "node:test";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta"; ';

test("an unused macro root is checked for stage escapes, but never initialized, even without application roots", (t) => {
  const f = diskProject(t);
  const body = (expr: string) =>
    `${meta}const n=17; throw new Error("unused root initialized"); export function make():Quote<number>{return quote {${expr}};}`;
  f.write("tsconfig.json", config(["src/lib.tmacro"]));
  f.write("src/lib.tmacro", body("n"));
  ok(f.native("--noEmit")); // Stock checking alone cannot see this stage escape.
  rejected(f.mprog("check", "-p", f.cfg), /splice|stage|build.only|quote cannot capture/u);
  assert.deepEqual(tree(f.path("out")), {});
  f.write("src/lib.tmacro", body("~{n}"));
  ok(f.mprog("check", "-p", f.cfg));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(Object.keys(tree(f.path("out"))), [".mprog-owner"]);
});

test("a separately rooted unused macro receives the same stage checks as an imported macro without initializing its ordinary dependencies", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts", "src/unused.tmacro"], { sourceMap: true }));
  f.write("src/main.ts", "export const n=42;");
  f.write("src/helper.ts", 'throw new Error("unused host dependency ran"); export const seed=9;');
  const body = (expr: string) =>
    `${meta}import {seed} from "./helper.js"; const n=seed; export function make():Quote<number>{return quote {${expr}};}`;
  f.write("src/unused.tmacro", body("n"));
  ok(f.native("--noEmit"));
  rejected(f.mprog("build", "-p", f.cfg), /splice|stage|build.only|quote cannot capture/u);
  assert.deepEqual(tree(f.path("out")), {});
  f.write("src/unused.tmacro", body("~{n}"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(Object.keys(tree(f.path("out"))).sort(), [
    ".mprog-owner",
    "main.d.ts",
    "main.js",
    "main.js.map",
  ]);
});
