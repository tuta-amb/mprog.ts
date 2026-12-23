import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { toRootedFilePath } from "typescript/path";
import { runConfiguredPlan } from "../../src/build-worker.ts";
import { config, diskProject, ok } from "../support/configured-project.ts";

const workerURL = new URL("../../src/build-worker.ts", import.meta.url).href;
const mapperURL = new URL("../../dist/mapper.js", import.meta.url).href;
const imports = `import {runConfiguredBuild,runConfiguredPlan} from ${JSON.stringify(workerURL)};`;

function fixture(t: TestContext) {
  const f = diskProject(t);
  const authored =
    'import {next} from "./state.tmacro" with {type:"macro"};\r\nexport const value=[next(),next()];';
  const main = f.write("src/main.ts", authored);
  f.write(
    "src/state.tmacro",
    `import type {Quote} from "mprog.ts/meta";declare const console:{log(text:string):void};
console.log("builder initializer");let n=0;export function next():Quote<number>{const v=++n;return quote{~{v}};}`,
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  const request = { config: f.cfg, removedPaths: [], build: true, entry: main };
  const previous = f.write("out/previous.js", "previous good output");
  return { f, request, authored, main, previous };
}

test("a native planner admits, checks and rechecks physical candidate bytes without replaying builders", {
  timeout: 45_000,
}, async (t) => {
  const { f, request, authored, main, previous } = fixture(t);
  const result = f.node(
    "--input-type=module",
    "--eval",
    `${imports}
const request=${JSON.stringify(request)};
const initial=await runConfiguredPlan(request);
if(initial.kind!=="expansion")throw Error("expected native admission");
const candidate=await runConfiguredBuild({config:request.config,removedPaths:request.removedPaths,expectedRevision:initial.revision},true);
const ready=await runConfiguredPlan({...request,candidate});
const fresh=await runConfiguredPlan({...request,candidate});
if(ready.kind!=="ready"||fresh.kind!=="ready")throw Error("expected checked plan");
process.stdout.write(JSON.stringify({admitted:{kind:initial.kind,inputs:[...initial.inputs],outDir:initial.outDir,revision:initial.revision},candidate,products:[...ready.files],recheck:[...fresh.files],inputs:[...ready.inputs]}));`,
  );
  const report = JSON.parse(ok(result)) as {
    admitted: { kind: string; inputs: string[]; outDir: string; revision: string };
    candidate: { revision: string };
    products: [string, string][];
    recheck: [string, string][];
    inputs: string[];
  };
  assert.equal(report.admitted.kind, "expansion");
  assert.equal(report.admitted.outDir, toRootedFilePath(f.path("out"), undefined));
  assert.equal(report.admitted.revision, report.candidate.revision);
  assert.ok(report.admitted.inputs.includes(toRootedFilePath(main, undefined)));
  assert.ok(report.admitted.inputs.includes(toRootedFilePath(f.cfg, undefined)));
  assert.deepEqual(report.products, report.recheck);
  assert.deepEqual(report.inputs, report.admitted.inputs);
  assert.equal(result.stderr.split(/\r?\n/u).filter((s) => s === "builder initializer").length, 1);
  const js = new Map(report.products).get(toRootedFilePath(f.path("out/main.js"), undefined));
  assert.ok(js);
  const app = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  assert.deepEqual(app.value, [1, 2]);
  assert.equal(readFileSync(main, "utf8"), authored);
  assert.equal(readFileSync(previous, "utf8"), "previous good output");
  assert.equal(existsSync(f.path("out/main.js")), false);
});

test("failed configured planning leaves builders and existing output untouched", {
  timeout: 30_000,
}, (t) => {
  const { f, request, previous } = fixture(t);
  f.write("tsconfig.json", config(["src/main.ts"], { outDir: undefined }));
  const result = f.node(
    "--input-type=module",
    "--eval",
    `${imports}
try{await runConfiguredPlan(${JSON.stringify(request)});throw Error("unexpected success");}
catch(e){process.stdout.write(e.message);}`,
  );
  assert.match(ok(result), /outDir/iu);
  assert.doesNotMatch(result.stderr, /builder initializer/u);
  assert.equal(readFileSync(previous, "utf8"), "previous good output");
  assert.equal(existsSync(f.path("out/main.js")), false);
});

/** Exercise a real native content-mapper process during planning, not a mock
 * delay in the supervisor. Only the disposable project's mapper launcher is
 * slow; when released it delegates to the actual compiled mprog mapper. */
function slowMapper(t: TestContext) {
  const { f, request, previous } = fixture(t);
  const pkg = f.path("node_modules/mprog.ts");
  assert.ok(lstatSync(pkg).isSymbolicLink());
  rmSync(pkg, { recursive: true, force: true });
  f.write("node_modules/mprog.ts/package.json", {
    name: "mprog.ts",
    version: "0.1.0",
    type: "module",
    exports: { "./meta": { types: "./types/meta.d.ts" } },
    typescript: {
      contentMapper: { exec: ["node", "slow.mjs"], extensions: [".tmacro"], compilerOptions: [] },
    },
  });
  f.write(
    "node_modules/mprog.ts/types/meta.d.ts",
    readFileSync(new URL("../../types/meta.d.ts", import.meta.url), "utf8"),
  );
  const entered = f.path("mapper-entered");
  const released = f.path("mapper-released");
  f.write(
    "node_modules/mprog.ts/slow.mjs",
    `import {writeFileSync} from "node:fs";
import {serveMapper} from ${JSON.stringify(mapperURL)};
writeFileSync(${JSON.stringify(entered)},String(process.pid));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25000);
writeFileSync(${JSON.stringify(released)},"unexpected release");serveMapper();`,
  );
  return { f, request, previous, entered, released };
}

test("cancellation interrupts a natively observed slow mapper during nonexecuting planning", {
  timeout: 40_000,
}, async (t) => {
  const { request, entered, released, previous, f } = slowMapper(t);
  const controller = new AbortController();
  const outcome = runConfiguredPlan({
    ...request,
    signal: controller.signal,
    timeoutMs: 30_000,
  }).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  try {
    const until = performance.now() + 15_000;
    while (!existsSync(entered) && performance.now() < until) {
      await sleep(20);
    }
    assert.ok(existsSync(entered), "the native mapper actually started in the planner");
    controller.abort();
    assert.match(await outcome, /abort/iu);
    assert.equal(
      existsSync(released),
      false,
      "the planner must not wait for the native mapper to return",
    );
    assert.equal(readFileSync(previous, "utf8"), "previous good output");
    assert.equal(existsSync(f.path("out/main.js")), false);
  } finally {
    controller.abort();
    await outcome;
  }
});

test("the native planning worker has a real wall deadline even before the first macro", {
  timeout: 30_000,
}, async (t) => {
  const { request, released, previous, f } = slowMapper(t);
  // Native mapper initialization has its own five-second limit. The outer
  // deadline must win even if a busy machine spends that budget starting TS;
  // the preceding synchronized test independently proves the mapper is live.
  await assert.rejects(runConfiguredPlan({ ...request, timeoutMs: 3_500 }), /timed out/iu);
  assert.equal(existsSync(released), false);
  assert.equal(readFileSync(previous, "utf8"), "previous good output");
  assert.equal(existsSync(f.path("out/main.js")), false);
});

test("fresh native planning rechecks the same conditioned runtime proof without replaying the builder", {
  timeout: 45_000,
}, (t) => {
  const { f, request, previous } = fixture(t);
  f.write("tsconfig.json", config(["src/main.ts"], { customConditions: ["development"] }));
  f.write(
    "src/state.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {answer} from "runtime-dep";declare const console:{log(text:string):void};console.log("builder initializer");export function next():Quote<number>{return quote{answer()};}',
  );
  f.write("node_modules/runtime-dep/package.json", {
    name: "runtime-dep",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./types.d.ts", development: "./dev.js", default: "./base.js" } },
  });
  f.write("node_modules/runtime-dep/types.d.ts", "export declare function answer():number;");
  const executable = f.write(
    "node_modules/runtime-dep/dev.js",
    "export function answer(){return 42;}",
  );
  f.write("node_modules/runtime-dep/base.js", "export function answer(){return 13;}");
  const run = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `${imports}
import {writeFileSync} from "node:fs";
const request=${JSON.stringify(request)};const initial=await runConfiguredPlan(request);
if(initial.kind!=="expansion")throw Error("expected native admission");
const candidate=await runConfiguredBuild({config:request.config,removedPaths:request.removedPaths,expectedRevision:initial.revision},true);
const ready=await runConfiguredPlan({...request,candidate});
if(ready.kind!=="ready")throw Error("expected checked plan");
writeFileSync(${JSON.stringify(executable)},"export function answer(){return 43;}");
let failure="unexpected success";try{await runConfiguredPlan({...request,candidate});}catch(e){failure=e.message;}
process.stdout.write(JSON.stringify({proofs:candidate.runtimeProofs,failure}));`,
    ],
    {
      cwd: f.elsewhere,
      encoding: "utf8",
      timeout: 40_000,
      windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: "--conditions=development" },
    },
  );
  const report = JSON.parse(ok(run)) as { proofs: { url: string }[]; failure: string };
  assert.ok(report.proofs.length >= 1);
  assert.ok(report.proofs.every((proof) => proof.url.endsWith("/dev.js")));
  assert.match(report.failure, /runtime metadata or executable changed/iu);
  assert.equal(run.stderr.split(/\r?\n/u).filter((s) => s === "builder initializer").length, 1);
  assert.equal(readFileSync(previous, "utf8"), "previous good output");
});
