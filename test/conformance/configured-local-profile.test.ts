import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function fixture(t: TestContext, condition: string) {
  const f = diskProject(t);
  const mark = f.path("runtime-package-executed");
  f.write("node_modules/edition/package.json", {
    name: "edition",
    type: "module",
    version: "1.0.0",
    exports: {
      [condition]: { types: "./flag.d.ts", import: "./flag.mjs" },
      default: { types: "./base.d.ts", import: "./base.mjs" },
    },
  });
  for (const [name, n] of [
    ["base", 13],
    ["flag", 42],
  ] as const) {
    f.write(`node_modules/edition/${name}.d.ts`, `export declare function branch():${n};`);
    f.write(
      `node_modules/edition/${name}.mjs`,
      `import {appendFileSync} from "node:fs";appendFileSync(${JSON.stringify(mark)}, "${name} ");export function branch(){return ${n}}`,
    );
  }
  f.write(
    "src/relay.ts",
    'import {branch} from "edition";export function choose(){return branch()}',
  );
  f.write(
    "src/local.ts",
    'import {choose} from "./relay.js";export function value(){return choose()}export function stable(){return 13 as const}',
  );
  f.write(
    "src/app.mts",
    'import {make} from "./build.tmacro" with {type:"macro"};export const answer=make();',
  );
  function setup(type: number, name: "stable" | "value", ...conditions: string[]) {
    f.write("tsconfig.json", config(["src/app.mts"], { customConditions: conditions }));
    f.write(
      "src/build.tmacro",
      `import type {Quote} from "mprog.ts/meta";import {${name}} from "./local.js";export function make():Quote<${type}>{return quote{${name}()};}`,
    );
  }
  const marks = () => (existsSync(mark) ? readFileSync(mark, "utf8") : "");
  const build = (...flags: string[]) => f.node(...flags, cli, "build", "-p", f.cfg);
  const output = (...flags: string[]) =>
    ok(
      f.node(
        ...flags,
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(pathToFileURL(f.path("out/app.mjs")).href)})).answer)`,
      ),
    ).trim();
  return { f, setup, marks, build, output };
}

test("a transported local function retains its native transitive condition-dependent type, not just its emitted JS pathname", (t) => {
  const { f, setup, marks, build, output } = fixture(t, "node-addons");
  setup(13, "stable"); // Same producer/ordinary package dependency, independent selected value.
  ok(build());
  assert.equal(marks(), "", "proof is not evaluation");
  assert.equal(output(), "13");
  const prior = tree(f.path("out"));
  const before = marks();
  setup(13, "value");
  ok(f.native("--noEmit"));
  rejected(f.native("--noEmit", "--customConditions", "node-addons"), /TS2322/u);
  const bad = build();
  if (bad.status === 0) {
    assert.fail(`the published 13-typed local helper actually returns ${output()}`);
  }
  rejected(bad, /condition.*(?:owner|declaration|depend)/iu);
  assert.deepEqual(tree(f.path("out")), prior);
  assert.equal(marks(), before);
  ok(build("--no-addons"));
  assert.equal(output("--no-addons"), "13");
  setup(42, "value", "node-addons");
  ok(build());
  assert.equal(output(), "42");
});

test("independent or discarded local runtime values impose no unrelated custom condition", (t) => {
  const { f, setup, marks, build, output } = fixture(t, "development");
  setup(13, "stable", "development");
  ok(build());
  assert.equal(output(), "13");
  setup(42, "value", "development");
  f.write(
    "src/build.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {value,stable} from "./local.js";export function make():Quote<13>{const dropped=quote{value()};return quote{stable()};}',
  );
  ok(f.native("--noEmit"));
  ok(build());
  assert.equal(output(), "13");
  const previous = tree(f.path("out"));
  const before = marks();
  setup(42, "value", "development");
  ok(f.native("--noEmit"));
  const bad = build();
  if (bad.status === 0) {
    assert.fail(`local helper typed by development returned ${output()}`);
  }
  rejected(bad, /condition.*(?:owner|declaration|depend)/iu);
  assert.deepEqual(tree(f.path("out")), previous);
  assert.equal(marks(), before);
  ok(build("--conditions=development"));
  assert.equal(output("--conditions=development"), "42");
});

test("fresh publication planning rechecks a local declaration family against the actual Node profile without loading helpers", (t) => {
  const { f, setup, marks } = fixture(t, "node-addons");
  setup(13, "value");
  const worker = new URL("../../src/build-worker.ts", import.meta.url).href;
  const r = f.node(
    "--input-type=module",
    "-e",
    `import {runConfiguredBuild,runConfiguredPlan} from ${JSON.stringify(worker)};
    const req={config:${JSON.stringify(f.cfg)},build:true,removedPaths:[]};
    process.env.NODE_OPTIONS='--no-addons';
    const first=await runConfiguredPlan(req);
    const candidate=await runConfiguredBuild({...req,expectedRevision:first.revision});
    if(!candidate.runtimeProofs.some(p=>p.local))throw Error("missing local proof");
    if((await runConfiguredPlan({...req,candidate})).kind!=='ready')throw Error("matching proof failed");
    delete process.env.NODE_OPTIONS;
    try {await runConfiguredPlan({...req,candidate});console.log("unexpected success")}catch(e){console.log(String(e))}`,
  );
  assert.match(ok(r), /condition.*(?:owner|declaration|depend)/iu);
  assert.equal(marks(), "");
  assert.deepEqual(tree(f.path("out")), {});
});
