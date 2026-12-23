import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { config, diskProject, ok, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const mark = 'with {type:"macro"}';

test("the entire demanded ordinary graph must parse and link natively before sibling initializers", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts"]));
  f.write(
    "src/main.ts",
    `import {outer} from "./outer.tmacro" ${mark}; export const value=outer();`,
  );
  f.write(
    "src/ready.tmacro",
    meta +
      'declare const console:{log(s:string):void};console.log("earlier initializer ran");export function ready():Quote<number>{return quote{1}}',
  );
  f.write(
    "src/outer.tmacro",
    meta +
      `import {ready} from "./ready.tmacro" ${mark};import {answer} from "proof-ordinary";export function outer():Quote<number>{return quote{~{ready()}+~{answer()}}}`,
  );
  const pkg = "node_modules/proof-ordinary/";
  f.write(`${pkg}package.json`, {
    name: "proof-ordinary",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.mjs" } },
  });
  f.write(`${pkg}index.d.ts`, "export declare function answer():number;");
  f.write(`${pkg}dep.mjs`, "export const present=42;");
  f.write(`${pkg}relay.mjs`, 'export {present as forwarded} from "./dep.mjs";');
  f.write(
    `${pkg}index.mjs`,
    'import {forwarded} from "./relay.mjs";export function answer(){return forwarded;}',
  );
  assert.equal(ok(f.mprog("build", "-p", f.cfg)).trim(), "earlier initializer ran");
  const before = tree(f.path("out"));
  const output = pathToFileURL(f.path("out/main.js")).href;
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(output)})).value)`,
      ),
    ).trim(),
    "43",
  );
  for (const [code, reason] of [
    [
      "export function answer(){return 2;} const bad:number=3;",
      /SyntaxError|const declaration|Unexpected token/iu,
    ],
    ['import {absent} from "./relay.mjs";export function answer(){return absent;}', /absent/iu],
    ['import {absent} from "node:fs";export function answer(){return absent;}', /absent/iu],
    [
      "class C { [await 1]() {} };export function answer(){return C.name.length;}",
      /top.level await|asynchronous/iu,
    ],
  ] as const) {
    f.write(`${pkg}index.mjs`, code);
    const r = f.mprog("build", "-p", f.cfg);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, reason);
    assert.doesNotMatch(r.stdout + r.stderr, /earlier initializer ran/u);
    assert.deepEqual(tree(f.path("out")), before);
  }
  // A genuine authored runtime exception isn't a syntax or link defect. Node
  // still evaluates the admitted graph once in its normal order.
  f.write(
    `${pkg}index.mjs`,
    'console.log("ordinary initializer ran");export function answer(){throw Error("authored throw");}',
  );
  const thrown = f.mprog("build", "-p", f.cfg);
  assert.notEqual(thrown.status, 0);
  assert.match(thrown.stderr, /authored throw/u);
  assert.deepEqual(thrown.stdout.trim().split(/\r?\n/u), [
    "earlier initializer ran",
    "ordinary initializer ran",
  ]);
  assert.deepEqual(tree(f.path("out")), before);
});
