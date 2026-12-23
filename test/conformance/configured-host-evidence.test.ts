import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { toRootedFilePath } from "typescript/path";
import { runConfiguredBuild, runConfiguredPlan } from "../../src/build-worker.ts";
import { config, diskProject, ok } from "../support/configured-project.ts";

test("fresh planner revalidates observed ordinary host executable bytes and native static resolutions without replay", {
  timeout: 45_000,
}, async (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts"]));
  f.write(
    "src/main.ts",
    'import {make} from "./make.tmacro" with {type:"macro"};export const answer=make();',
  );
  f.write(
    "src/make.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {answer} from "host-helper";export function make():Quote<number>{const n=answer();return quote{~{n}};}',
  );
  f.write("node_modules/host-helper/package.json", {
    name: "host-helper",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
  });
  f.write("node_modules/host-helper/index.d.ts", "export declare function answer():number;");
  const marker = f.path("host-initialized");
  const executable = f.write(
    "node_modules/host-helper/index.js",
    `import {appendFileSync} from "node:fs";appendFileSync(${JSON.stringify(marker)},"initialized\\n");export function answer(){return 42;}`,
  );
  const previous = f.write("out/previous.js", "previous good output");
  const admission = { config: f.cfg, removedPaths: [], build: true };
  const initial = await runConfiguredPlan(admission);
  assert.equal(initial.kind, "expansion");
  assert.equal(existsSync(marker), false, "native admission cannot evaluate an ordinary helper");
  const candidate = await runConfiguredBuild({
    config: f.cfg,
    removedPaths: [],
    expectedRevision: initial.revision,
  });
  assert.equal(readFileSync(marker, "utf8"), "initialized\n");
  const evidence = candidate.hostExecutable;
  assert.ok(evidence, "actual checked host-executable observations must cross IPC");
  assert.ok(
    evidence.files.some((entry) => entry.path === resolve(executable) && entry.revision !== null),
  );
  assert.ok(evidence.resolutions.some((entry) => entry.specifier === "host-helper"));
  assert.ok(
    evidence.resolutions.some((entry) => entry.specifier === "node:fs" && entry.url === "node:fs"),
  );
  const ready = await runConfiguredPlan({ ...admission, candidate });
  assert.equal(ready.kind, "ready");
  assert.equal(
    readFileSync(marker, "utf8"),
    "initialized\n",
    "fresh planning is not a second initializer",
  );
  const js = ready.files.get(toRootedFilePath(f.path("out/main.js"), undefined));
  assert.ok(js);
  assert.doesNotMatch(js, /host-helper|mprog\.ts|\.tmacro/u);
  assert.equal((await import(`data:text/javascript,${encodeURIComponent(js)}`)).answer, 42);
  // Native .d.ts and application graph stay unchanged. Only the executable
  // file observed by the first worker changes, so native typechecking alone
  // is insufficient. Rechecking must never import this new implementation.
  f.write(
    "node_modules/host-helper/index.js",
    'throw Error("must never replay the ordinary initializer");export function answer(){return 99;}',
  );
  await assert.rejects(
    runConfiguredPlan({ ...admission, candidate }),
    /ordinary executable build dependency changed/iu,
  );
  assert.equal(readFileSync(marker, "utf8"), "initialized\n");
  assert.equal(readFileSync(previous, "utf8"), "previous good output");
  assert.equal(existsSync(f.path("out/main.js")), false);
});

test("a fresh planner refuses changed native host conditions even when every observed file is unchanged", {
  timeout: 45_000,
}, (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts"], { customConditions: ["development"] }));
  f.write(
    "src/main.ts",
    'import {make} from "./make.tmacro" with {type:"macro"};export const value=make();',
  );
  f.write(
    "src/make.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {answer} from "host-helper";export function make():Quote<number>{const n=answer();return quote{~{n}};}',
  );
  f.write("node_modules/host-helper/package.json", {
    name: "host-helper",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./index.d.ts", development: "./dev.js", default: "./base.js" } },
  });
  f.write("node_modules/host-helper/index.d.ts", "export declare function answer():number;");
  const marker = f.path("development-host");
  f.write(
    "node_modules/host-helper/dev.js",
    `import {appendFileSync} from "node:fs";appendFileSync(${JSON.stringify(marker)},"dev initialized\\n");export function answer(){return 42;}`,
  );
  f.write(
    "node_modules/host-helper/base.js",
    'throw Error("wrong condition initialized");export function answer(){return 13;}',
  );
  const worker = new URL("../../src/build-worker.ts", import.meta.url).href;
  const request = { config: f.cfg, removedPaths: [], build: true };
  const result = f.node(
    "--input-type=module",
    "--eval",
    `import {runConfiguredBuild,runConfiguredPlan} from ${JSON.stringify(worker)};
process.env.NODE_OPTIONS="--conditions=development";
const admission=${JSON.stringify(request)};const initial=await runConfiguredPlan(admission);
if(initial.kind!=="expansion")throw Error("expected native demand");
const candidate=await runConfiguredBuild({config:admission.config,removedPaths:admission.removedPaths,expectedRevision:initial.revision});
const ready=await runConfiguredPlan({...admission,candidate});
if(ready.kind!=="ready")throw Error("same conditions must pass");
delete process.env.NODE_OPTIONS;
let failure="unexpected success";try{await runConfiguredPlan({...admission,candidate});}catch(e){failure=e.message;}
process.stdout.write(JSON.stringify({resolutions:candidate.hostExecutable.resolutions,failure}));`,
  );
  const report = JSON.parse(ok(result)) as {
    resolutions: { specifier: string; url: string }[];
    failure: string;
  };
  assert.ok(
    report.resolutions.some(
      (item) => item.specifier === "host-helper" && item.url.endsWith("/dev.js"),
    ),
  );
  assert.match(report.failure, /ordinary executable module resolution changed/iu);
  assert.equal(readFileSync(marker, "utf8"), "dev initialized\n");
  assert.equal(existsSync(f.path("out")), false);
});
