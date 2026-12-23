import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { config, diskProject, ok, tree } from "../support/configured-project.ts";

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
