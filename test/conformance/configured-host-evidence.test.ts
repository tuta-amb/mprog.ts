import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { toRootedFilePath } from "typescript/path";
import { runConfiguredBuild, runConfiguredPlan } from "../../src/build-worker.ts";
import { config, diskProject } from "../support/configured-project.ts";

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
