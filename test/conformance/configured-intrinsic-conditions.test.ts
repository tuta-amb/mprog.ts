import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
function project(t: TestContext, intrinsic: string, mapped = false) {
  const f = diskProject(t);
  const marker = f.path("editions-run");
  const extension = mapped ? "tmacro" : "d.ts";
  f.write("node_modules/edition/package.json", {
    name: "edition",
    version: "1.0.0",
    type: "module",
    exports: {
      ".": {
        [intrinsic]: { types: `./flagged.${extension}`, import: "./flagged.mjs" },
        default: { types: `./plain.${extension}`, import: "./plain.mjs" },
      },
      "./stable": { types: "./plain.d.ts", import: "./plain.mjs" },
    },
  });
  for (const [name, n] of [
    ["flagged", 42],
    ["plain", 13],
  ] as const) {
    f.write(`node_modules/edition/${name}.d.ts`, `export declare function branch():${n};`);
    if (mapped) {
      f.write(
        `node_modules/edition/${name}.tmacro`,
        `import type {Quote} from "mprog.ts/meta";throw Error("a type condition is not a builder");export function branch():Quote<${n}>{return quote{${n}};}`,
      );
    }
    f.write(
      `node_modules/edition/${name}.mjs`,
      `import {appendFileSync} from "node:fs";appendFileSync(${JSON.stringify(marker)},"${name} ");export function branch(){return ${n};}`,
    );
  }
  const configure = (...customConditions: string[]) =>
    f.write("tsconfig.json", config(["src/app.mts"], { customConditions }));
  const output = (...flags: string[]) =>
    ok(
      f.node(
        ...flags,
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(pathToFileURL(f.path("out/app.mjs")).href)})).answer)`,
      ),
    ).trim();
  const marks = () => (existsSync(marker) ? readFileSync(marker, "utf8") : "");
  const build = (...flags: string[]) => f.node(...flags, cli, "build", "-p", f.cfg);
  return { f, configure, output, marks, build };
}
test("node-addons cannot initialize a different typed ordinary build helper before admission", (t) => {
  const { f, configure, output, marks, build } = project(t, "node-addons");
  f.write(
    "src/app.mts",
    'import {choose} from "./make.tmacro" with {type:"macro"};export const answer=choose();',
  );
  const use = (n: number, spec = "edition") =>
    f.write(
      "src/make.tmacro",
      `import type {Quote} from "mprog.ts/meta";import {branch} from ${JSON.stringify(spec)};export function choose():Quote<number>{const value:${n}=branch();return quote{~{value}};}`,
    );
  configure("node-addons");
  use(42);
  ok(f.native("--noEmit"));
  ok(build());
  assert.equal(output(), "42");
  const previous = tree(f.path("out"));
  const initial = marks();
  assert.equal(initial, "flagged ");
  configure();
  use(13);
  ok(f.native("--noEmit"));
  const wrong = build();
  if (wrong.status === 0) {
    assert.fail(`TypeScript admitted 13, host used ${output()}; initialized: ${marks()}`);
  }
  rejected(
    wrong,
    /condition.*(?:owner|declaration|depend)|(?:owner|declaration|depend).*condition/iu,
  );
  assert.equal(marks(), initial);
  assert.deepEqual(tree(f.path("out")), previous);
  ok(build("--no-addons"));
  assert.equal(output(), "13");
  use(13, "edition/stable");
  ok(build());
  assert.equal(output(), "13");
});
test("a stable quoted declaration facade cannot hide an intrinsic module-sync branch change in its public dependency", (t) => {
  const { f, configure, output, marks, build } = project(t, "module-sync");
  f.write("node_modules/facade/package.json", {
    name: "facade",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.mjs" } },
  });
  f.write("node_modules/facade/index.d.ts", 'export {branch} from "edition";');
  f.write(
    "node_modules/facade/index.mjs",
    'import {branch as run} from "edition";export function branch(){return run()}',
  );
  f.write(
    "src/app.mts",
    'import {choose} from "./make.tmacro" with {type:"macro"};export const answer=choose();',
  );
  const use = (n: number) =>
    f.write(
      "src/make.tmacro",
      `import type {Quote} from "mprog.ts/meta";import {branch} from "facade";export function choose():Quote<${n}>{return quote{branch()};}`,
    );
  configure("module-sync");
  use(42);
  ok(f.native("--noEmit"));
  ok(build());
  assert.equal(marks(), "");
  assert.equal(output(), "42");
  const previous = tree(f.path("out"));
  const before = marks();
  configure();
  use(13);
  ok(f.native("--noEmit"));
  const wrong = build();
  if (wrong.status === 0) {
    assert.fail(`13-typed quote executes as ${output()}`);
  }
  rejected(
    wrong,
    /condition.*(?:owner|declaration|depend)|(?:owner|declaration|depend).*condition/iu,
  );
  assert.equal(marks(), before);
  assert.deepEqual(tree(f.path("out")), previous);
  ok(build("--no-require-module"));
  assert.equal(output("--no-require-module"), "13");
});
test("an ordinary mapped declaration cannot certify the Node intrinsic edition of the same package", (t) => {
  const { f, configure, output, marks, build } = project(t, "node-addons", true);
  const use = (n: number) =>
    f.write("src/app.mts", `import {branch} from "edition";export const answer:${n}=branch();`);
  configure("node-addons");
  use(42);
  ok(f.native("--noEmit"));
  ok(build());
  assert.equal(marks(), "");
  assert.equal(output(), "42");
  const previous = tree(f.path("out"));
  const before = marks();
  configure();
  use(13);
  ok(f.native("--noEmit"));
  const wrong = build();
  if (wrong.status === 0) {
    assert.fail(`wrong edition of ordinary mapped package: ${output()}`);
  }
  rejected(
    wrong,
    /condition.*(?:owner|declaration|depend)|(?:owner|declaration|depend).*condition/iu,
  );
  assert.equal(marks(), before);
  assert.deepEqual(tree(f.path("out")), previous);
});
