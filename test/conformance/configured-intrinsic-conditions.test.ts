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
test("a private typeof witness for a quoted imported field requires the actual native runtime condition", (t) => {
  const { f, configure, output, marks, build } = project(t, "node-addons");
  f.write(
    "src/app.mts",
    'import {choose} from "./make.tmacro" with {type:"macro"};const pick=()=>-99;export const answer=choose()+0*pick();',
  );
  f.write(
    "src/make.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {branch as pick} from "edition";export function choose():Quote<number>{const r=quote{({read:pick})};return quote{~{r}.read()};}',
  );
  configure("node-addons");
  ok(f.native("--noEmit"));
  ok(build());
  assert.equal(marks(), "");
  assert.equal(output(), "42");
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  const initialized = marks();
  configure();
  ok(f.native("--noEmit"));
  rejected(
    build(),
    /condition.*(?:owner|declaration|depend)|(?:owner|declaration|depend).*condition/iu,
  );
  assert.equal(marks(), initialized);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
  ok(build("--no-addons"));
  assert.equal(marks(), initialized);
  assert.equal(output("--no-addons"), "13");
  const seen = marks();
  // Even on the mismatched route, a dropped quote must not leave a query or
  // an otherwise-unused import. Executing the published application is inert.
  f.write(
    "src/drop.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function drop(_v:Quote<unknown>):Quote<number>{return quote{0};}',
  );
  f.write(
    "src/make.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {branch as pick} from "edition";import {drop} from "./drop.tmacro" with {type:"macro"};export function choose():Quote<number>{void quote{({read:pick})};const r=quote{({read:pick})};return quote{drop(~{r})};}',
  );
  ok(build());
  assert.doesNotMatch(readFileSync(f.path("out/app.mjs"), "utf8"), /edition|\$mprog\$runtime/u);
  assert.equal(output(), "0");
  assert.equal(marks(), seen);
});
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

function globalFacade(t: TestContext) {
  const { f, output, marks, build } = project(t, "node-addons");
  f.write("tsconfig.json", config(["src/app.mts", "src/globals.mts"]));
  f.write("src/globals.mts", 'import type {} from "edition";export {};');
  f.write(
    "src/app.mts",
    'import {choose} from "./make.tmacro" with {type:"macro"};export const answer=choose();',
  );
  for (const [name, n] of [
    ["flagged", 42],
    ["plain", 13],
  ] as const) {
    f.write(
      `node_modules/edition/${name}.d.ts`,
      `declare global { type GlobalEdition=${n}; } export declare function branch():${n};`,
    );
  }
  f.write("node_modules/facade/package.json", {
    name: "facade",
    version: "1.0.0",
    type: "module",
    exports: { types: "./index.d.ts", import: "./index.mjs" },
  });
  f.write(
    "node_modules/facade/index.d.ts",
    'export declare function branch():GlobalEdition;export declare function stable():13;export type Other=typeof import("edition").branch;',
  );
  f.write(
    "node_modules/facade/index.mjs",
    'import {branch as selected} from "edition";export function branch(){return selected()} export function stable(){return 13}',
  );
  return { f, marks, build, output };
}
test("a matching quoted global supplier keeps its native literal without evaluating the helper at build time", (t) => {
  const { f, marks, build, output } = globalFacade(t);
  f.write(
    "src/app.mts",
    'import {choose} from "./make.tmacro" with {type:"macro"};type GlobalEdition=42;const branch=():GlobalEdition=>42;export const decoy=branch();export const answer=choose();',
  );
  f.write(
    "src/make.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {branch} from "facade";export function choose():Quote<13>{return quote{branch()};}',
  );
  ok(f.native("--noEmit"));
  ok(build("--no-addons"));
  assert.equal(marks(), "");
  assert.equal(output("--no-addons"), "13");
  assert.equal(marks(), "plain ");
});

test("an identical global literal from a different conditional file is not the same native owner", (t) => {
  const { f, marks, build, output } = globalFacade(t);
  for (const extension of ["d.ts", "mjs"]) {
    f.write(
      `node_modules/edition/flagged.${extension}`,
      readFileSync(f.path(`node_modules/edition/plain.${extension}`), "utf8"),
    );
  }
  f.write(
    "src/make.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {branch} from "facade";export function choose():Quote<13>{return quote{branch()};}',
  );
  ok(f.native("--noEmit"));
  ok(f.native("--noEmit", "--customConditions", "node-addons"));
  ok(build("--no-addons"));
  assert.equal(marks(), "");
  assert.equal(output("--no-addons"), "13");
  const before = marks();
  const previous = tree(f.path("out"));
  rejected(build(), /condition.*(?:owner|declaration|depend)/iu);
  assert.equal(marks(), before);
  assert.deepEqual(tree(f.path("out")), previous);
});

test("a nominal signature parameter stays unnameable without poisoning a discarded quote", (t) => {
  const { f, marks, build, output } = globalFacade(t);
  f.write(
    "node_modules/facade/index.d.ts",
    "declare class Private{private brand:undefined} export declare function branch(input?:Private):GlobalEdition;export declare function stable():13;",
  );
  const use = (demand: boolean) =>
    f.write(
      "src/make.tmacro",
      `import type {Quote} from "mprog.ts/meta";import {branch,stable} from "facade";export function choose():Quote<13>{const q=quote{branch()};return ${demand ? "q" : "quote{stable()}"};}`,
    );
  use(false);
  ok(f.native("--noEmit"));
  ok(build("--no-addons"));
  assert.equal(marks(), "");
  assert.equal(output("--no-addons"), "13");
  const before = marks();
  const previous = tree(f.path("out"));
  use(true);
  ok(f.native("--noEmit"));
  rejected(build("--no-addons"), /native construction type/u);
  assert.equal(marks(), before);
  assert.deepEqual(tree(f.path("out")), previous);
});

test("only the selected public declaration pays for a changed global type supplier", (t) => {
  const { f, marks, build, output } = globalFacade(t);
  const use = (name: string) =>
    f.write(
      "src/make.tmacro",
      `import type {Quote} from "mprog.ts/meta";import {${name} as selected} from "facade";export function choose():Quote<13>{return quote{selected()};}`,
    );
  use("stable");
  ok(f.native("--noEmit"));
  ok(f.native("--noEmit", "--customConditions", "node-addons"));
  ok(build());
  assert.equal(marks(), "");
  assert.equal(output(), "13");
  const previous = tree(f.path("out"));
  const before = marks();
  use("branch");
  ok(f.native("--noEmit"));
  rejected(f.native("--noEmit", "--customConditions", "node-addons"), /TS2322/u);
  const wrong = build();
  if (wrong.status === 0) {
    assert.fail(`global supplier gave a 13-typed quote the runtime value ${output()}`);
  }
  rejected(
    wrong,
    /condition.*(?:owner|declaration|depend)|(?:owner|declaration|depend).*condition/iu,
  );
  assert.equal(marks(), before);
  assert.deepEqual(tree(f.path("out")), previous);
});

test("fresh planning rechecks intrinsic TS ownership even when the executable URL and all bytes stay fixed", (t) => {
  const { f, configure, marks } = project(t, "node-addons");
  configure();
  f.write(
    "src/app.mts",
    'import {choose} from "./make.tmacro" with {type:"macro"};export const answer=choose();',
  );
  f.write(
    "src/make.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {branch} from "edition";export function choose():Quote<number>{return quote{branch()};}',
  );
  f.write("node_modules/edition/package.json", {
    name: "edition",
    type: "module",
    exports: {
      ".": {
        "node-addons": { types: "./flagged.d.ts", import: "./plain.mjs" },
        default: { types: "./plain.d.ts", import: "./plain.mjs" },
      },
    },
  });
  const worker = new URL("../../src/build-worker.ts", import.meta.url).href;
  const r = f.node(
    "--input-type=module",
    "-e",
    `import {runConfiguredBuild,runConfiguredPlan} from ${JSON.stringify(worker)};
    const req={config:${JSON.stringify(f.cfg)},build:true,removedPaths:[]};
    process.env.NODE_OPTIONS='--no-addons'; const initial=await runConfiguredPlan(req);
    const candidate=await runConfiguredBuild({config:req.config,removedPaths:[],expectedRevision:initial.revision});
    if((await runConfiguredPlan({...req,candidate})).kind!=='ready') throw Error('matching intrinsic profile must pass');
    delete process.env.NODE_OPTIONS;
    try{await runConfiguredPlan({...req,candidate});console.log('unexpected success')}catch(e){console.log(String(e))}`,
  );
  assert.match(ok(r), /condition.*(?:owner|declaration|depend)/iu);
  assert.equal(marks(), "");
  assert.deepEqual(tree(f.path("out")), {});
});

for (const stage of ["quote", "host"] as const) {
  test(`a discarded quote sharing an import cannot veto the ${stage}'s different surviving named export`, (t) => {
    const { f, marks, build, output } = globalFacade(t);
    const use = (bad: boolean) => {
      const kept = bad ? "changing" : "fixed";
      const dropped = bad ? "fixed" : "changing";
      const result =
        stage === "host" ? `const n:13=${kept}();return quote{~{n}};` : `return quote{${kept}()};`;
      f.write(
        "src/make.tmacro",
        `import type {Quote} from "mprog.ts/meta";import {branch as changing, stable as fixed} from "facade";export function choose():Quote<13>{const discarded=quote{${dropped}()};void discarded;${result}}`,
      );
    };
    use(false);
    ok(f.native("--noEmit"));
    ok(build());
    assert.equal(output(), "13");
    const previous = tree(f.path("out"));
    const before = marks();
    use(true);
    ok(f.native("--noEmit"));
    rejected(build(), /condition.*(?:owner|declaration|depend)/iu);
    assert.equal(marks(), before);
    assert.deepEqual(tree(f.path("out")), previous);
  });
}

test("a host literal '*' selects one declaration while a namespace still checks every owner", (t) => {
  const { f, marks, build, output } = globalFacade(t);
  f.write(
    "node_modules/facade/index.d.ts",
    'export declare function branch():GlobalEdition;declare function stable():13;export {stable as "*"};',
  );
  f.write(
    "node_modules/facade/index.mjs",
    'export {branch} from "edition";function stable(){return 13}export {stable as "*"};',
  );
  const use = (clause: string, call: string) =>
    f.write(
      "src/make.tmacro",
      `import type {Quote} from "mprog.ts/meta";import {branch} from "facade";import ${clause} from "facade";export function choose():Quote<13>{const dropped=quote{branch()};void dropped;const n:13=${call}();return quote{~{n}};}`,
    );
  use('{"*" as fixed}', "fixed");
  ok(f.native("--noEmit"));
  ok(build());
  assert.equal(output(), "13");
  const previous = tree(f.path("out"));
  const before = marks();
  use("* as ns", 'ns["*"]');
  ok(f.native("--noEmit"));
  rejected(build(), /condition.*(?:owner|declaration|depend)/iu);
  assert.equal(marks(), before);
  assert.deepEqual(tree(f.path("out")), previous);
});
