import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  config,
  type DiskProject,
  diskProject,
  ok,
  rejected,
  tree,
} from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const pkg = "node_modules/fixture-runtime/";
const app = 'import {make} from "./make.tmacro" with {type:"macro"};export const answer=make();';

function runApp(f: DiskProject) {
  const url = pathToFileURL(f.path("out/app.mjs")).href;
  return ok(
    f.node(
      "--input-type=module",
      "-e",
      `import {answer} from ${JSON.stringify(url)};console.log(answer);`,
    ),
  ).trim();
}

test("a quote transports local ESM export-list bindings, including empty, NUL and literal star names", (t) => {
  const f = diskProject(t);
  const marker = f.path("runtime-initialized");
  f.write("tsconfig.json", config(["src/app.mts"]));
  f.write("src/app.mts", app);
  f.write(`${pkg}package.json`, {
    name: "fixture-runtime",
    type: "module",
    exports: { types: "./index.d.mts", import: "./index.mjs" },
  });
  const entries = 'n as value, blank as "", zero as "\\u0000", star as "*"';
  f.write(
    `${pkg}index.d.mts`,
    `declare const n:number, blank:number, zero:number, star:number;export {${entries}};`,
  );
  f.write(`${pkg}extra.mjs`, "export const n=3;");
  f.write(
    `${pkg}index.mjs`,
    `import {n as other} from "./extra.mjs";
     export {${entries}};
     const {n, blank, zero, star} = {n: other, blank: 4, zero: 5, star: 6};
     process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(marker)}, "once");`,
  );
  f.write("src/local.mts", "export {real as answer}; const {real} = {real: 42};");
  f.write(
    "src/make.tmacro",
    `${meta}
     import {value as n, "" as empty, "\\u0000" as zero, "*" as star} from "fixture-runtime";
     import {answer as local} from "./local.mjs";
     export function make(): Quote<number> {
       return quote { n === 3 && empty === 4 && zero === 5 && star === 6 ? local : -1 };
     }`,
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(
    existsSync(marker),
    false,
    "checking runtime imports must not evaluate their modules",
  );
  assert.equal(runApp(f), "42");
  assert.equal(readFileSync(marker, "utf8"), "once");
});

test("an ordinary mapped package admits its own export-list alias but never certifies a forwarded binding as local", (t) => {
  const f = diskProject(t);
  const marker = f.path("runtime-initialized");
  const body = `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(marker)},"once");`;
  f.write("tsconfig.json", config(["src/app.mts"]));
  f.write(
    "src/app.mts",
    'import {make} from "fixture-runtime";import {one} from "./make.tmacro" with{type:"macro"};export const answer=make()+one();',
  );
  f.write(
    "src/make.tmacro",
    `${meta}
     (globalThis as {console?: {error(t: string): void}}).console?.error("UNRELATED-BUILDER");
     export function one(): Quote<number> { return quote { 1 }; }`,
  );
  f.write(`${pkg}package.json`, {
    name: "fixture-runtime",
    type: "module",
    exports: { types: "./signature.tmacro", import: "./index.mjs" },
  });
  f.write(
    `${pkg}signature.tmacro`,
    `${meta}export function make(): Quote<number> { return quote { 0 }; }`,
  );
  f.write(`${pkg}index.mjs`, `${body}const implementation=()=>41;export {implementation as make};`);
  f.write(`${pkg}left.mjs`, `${body}export const make=()=>41;export default make;`);
  f.write(`${pkg}right.mjs`, `${body}export const make=()=>13;`);
  ok(f.native("--noEmit"));
  const built = f.mprog("build", "-p", f.cfg);
  ok(built);
  assert.match(built.stderr, /UNRELATED-BUILDER/u);
  assert.equal(existsSync(marker), false);
  assert.equal(runApp(f), "42");
  const outputs = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  for (const source of [
    'export {x as make};import {missing as x} from "./left.mjs";',
    'import x from "./left.mjs";export {x as make};',
    'import * as x from "./left.mjs";export {x as make};',
    'export {make} from "./left.mjs";',
    'export * from "./left.mjs";export * from "./right.mjs";',
  ]) {
    f.write(`${pkg}index.mjs`, body + source);
    const message = rejected(f.mprog("build", "-p", f.cfg), /named ESM export/u);
    assert.doesNotMatch(message, /UNRELATED-BUILDER/u);
    assert.deepEqual(tree(f.path("out")), outputs);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  }
  f.write(`${pkg}index.mjs`, `${body}export {absent as make};`);
  const dangling = rejected(f.mprog("build", "-p", f.cfg), /Node ESM syntax/u);
  assert.doesNotMatch(dangling, /UNRELATED-BUILDER/u);
  assert.deepEqual(tree(f.path("out")), outputs);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
  assert.equal(readFileSync(marker, "utf8"), "once", "no rejected helper may execute");
});
