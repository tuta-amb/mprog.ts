import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta"; ';
const marked = 'with {type:"macro"}';

test("a genuinely used marked import is not an unused local just because expansion consumed the last call", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { noUnusedLocals: true, noUnusedParameters: true }),
  );
  f.write("src/make.tmacro", `${meta}export function one():Quote<number>{return quote {1};}`);
  f.write("src/app.ts", `import {one} from "./make.tmacro" ${marked}; export const n=one();`);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.match(readFileSync(f.path("out/app.js"), "utf8"), /1/u);
});

test("a runtime import carried by a generated residual operand disappears with the unused syntax even with verbatim modules", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts"], { verbatimModuleSyntax: true }));
  f.write(
    "src/drops.tmacro",
    `${meta}export function drop(x:Quote<number>):Quote<number>{return quote {5};}`,
  );
  f.write(
    "src/helper.ts",
    'throw Error("discarded helper initialized"); export const finish=(n:number)=>n+1;',
  );
  f.write(
    "src/make.tmacro",
    `${meta}import {drop} from "./drops.tmacro" ${marked}; import {finish} from "./helper.js"; export function make():Quote<number>{return quote {drop(finish(41))};}`,
  );
  f.write("src/app.ts", `import {make} from "./make.tmacro" ${marked}; export const n=make();`);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const outputs = tree(f.path("out"));
  assert.deepEqual(Object.keys(outputs).sort(), [".mprog-owner", "app.d.ts", "app.js"]);
  assert.doesNotMatch(outputs["app.js"].toString(), /finish|helper|\.tmacro/u);
  const url = `data:text/javascript,${encodeURIComponent(outputs["app.js"].toString())}`;
  assert.equal(
    ok(
      f.node("--input-type=module", "-e", `console.log((await import(${JSON.stringify(url)})).n)`),
    ).trim(),
    "5",
  );
});

test("checking a partially consumed marked import keeps other native alias declarations and their comments; genuinely unused authored names still fail", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts"], { noUnusedLocals: true }));
  f.write(
    "src/make.tmacro",
    meta +
      [1, 2, 3]
        .map((n) => `export function f${n}():Quote<number>{return quote {${n}};}`)
        .join("\n"),
  );
  const names = `import { f1 as first, /* keep: original middle */ f2 as middle,\n f3 as last, } from "./make.tmacro" ${marked};`;
  f.write("src/app.ts", names + "export const values=[middle(),last(),first()];");
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const bytes = readFileSync(f.path("out/app.js"), "utf8");
  assert.doesNotMatch(bytes, /f[123]|make.tmacro/u);
  const url = "data:text/javascript," + encodeURIComponent(bytes);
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
    [2, 3, 1],
  );
  f.write("src/app.ts", names + "export const values=[middle(),last()];");
  rejected(f.mprog("check", "-p", f.cfg), /TS6133|TS6192/u);
});
