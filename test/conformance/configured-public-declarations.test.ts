import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const nativeTsc = fileURLToPath(
  new URL("./bin/tsc", import.meta.resolve("typescript/package.json")),
);
const marked = 'import {seven} from "./value.tmacro" with {type:"macro"};';
const source = (specifier: string, macro = true) =>
  `${macro ? marked : ""} import type {Public} from ${JSON.stringify(specifier)}; export type API=Public; const checked:API="author"; export const answer=${macro ? "seven()" : "7"};`;
function project(t: TestContext) {
  const f = diskProject(t);
  const options = (overrides: object = {}) =>
    config(["src/app.ts"], { paths: { "public-shape": ["./src/private.ts"] }, ...overrides });
  f.write("tsconfig.json", options());
  f.write(
    "src/value.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function seven():Quote<number>{return quote {7};}',
  );
  f.write("src/private.ts", 'export type Public="author";');
  const app = f.write("src/app.ts", source("./private.js"));
  const consumer = f.write(
    "downstream.mts",
    'import type {API} from "./out/app.js"; const correct:API="author";',
  );
  const checkConsumer = () =>
    ok(
      f.node(nativeTsc, "--ignoreConfig", "--module", "nodenext", "--strict", "--noEmit", consumer),
    );
  return { f, options, app, checkConsumer };
}

test("a transformed application cannot publish a declaration that needs author-only paths; real relative outputs work", (t) => {
  const { f, checkConsumer } = project(t);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  checkConsumer();
  const before = tree(f.path("out"));
  f.write("src/app.ts", source("public-shape"));
  ok(f.native("--noEmit"));
  const error = rejected(f.mprog("build", "-p", f.cfg), /standalone.*declaration|TS2307/u);
  assert.match(error, /public-shape/u);
  assert.deepEqual(tree(f.path("out")), before);
  checkConsumer();
});

test("declaration-only macro publication validates the same prospective declaration graph while noEmit never replaces the last good files", (t) => {
  const { f, options, app, checkConsumer } = project(t);
  ok(f.mprog("build", "-p", f.cfg));
  const good = tree(f.path("out"));
  f.write("src/app.ts", source("public-shape"));
  f.write("tsconfig.json", options({ emitDeclarationOnly: true }));
  rejected(f.mprog("build", "-p", f.cfg), /standalone.*declaration|TS2307/u);
  assert.deepEqual(tree(f.path("out")), good);
  f.write("tsconfig.json", options({ noEmit: true }));
  ok(f.mprog("build", "-p", f.cfg));
  assert.match(ok(f.mprog("expand", app, "-p", f.cfg)), /const answer/u);
  assert.deepEqual(tree(f.path("out")), good);
  f.write("tsconfig.json", options({ emitDeclarationOnly: true }));
  f.write("src/app.ts", `${source("./private.js")} export type New="updated";`);
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(readFileSync(f.path("out/app.js"), "utf8"), good["app.js"].toString());
  assert.match(readFileSync(f.path("out/app.d.ts"), "utf8"), /New = "updated"/u);
  checkConsumer();
});

test("a genuinely macro-free configured build keeps stock path-alias and declaration emit semantics", (t) => {
  const { f } = project(t);
  f.write("src/app.ts", source("public-shape", false));
  ok(f.native("--outDir", f.path("stock")));
  ok(f.mprog("build", "-p", f.cfg));
  const stock = tree(f.path("stock"));
  for (const [name, bytes] of Object.entries(stock)) {
    assert.deepEqual(readFileSync(f.path(`out/${name}`)), bytes);
  }
  assert.match(stock["app.d.ts"].toString(), /public-shape/u);
});

test("a named package in the standalone consumer cannot replace an authored local type selected by paths, even when the declaration checks", (t) => {
  const { f, checkConsumer } = project(t);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  f.write("node_modules/dual/package.json", {
    name: "dual",
    type: "module",
    exports: { ".": { types: "./signature.tmacro", import: "./actual.mjs" } },
  });
  f.write(
    "node_modules/dual/signature.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function value():Quote<number>{return quote {1};}',
  );
  f.write("node_modules/dual/actual.mjs", "export function value(){return 7;}");
  f.write("node_modules/public-shape/package.json", {
    name: "public-shape",
    type: "module",
    exports: "./index.d.ts",
  });
  f.write("node_modules/public-shape/index.d.ts", 'export type Public="consumer";');
  f.write(
    "src/app.ts",
    `import {value} from "dual"; ${source("public-shape", false)} export const ordinary=value();`,
  );
  ok(f.native("--noEmit"));
  const error = rejected(f.mprog("build", "-p", f.cfg), /standalone|declaration.*owner/u);
  assert.match(error, /public-shape|private\.ts/u);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
  checkConsumer();
});
