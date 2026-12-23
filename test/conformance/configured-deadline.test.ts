import assert from "node:assert/strict";
import { test } from "node:test";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

test("the CLI deadline includes native planning for ordinary files, and a timed-out build never changes prior products", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts"]));
  f.write("src/app.ts", "export const value=1;");
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  f.write("src/app.ts", "export const value=2;");
  rejected(f.mprog("build", "-p", f.cfg, "--timeout-ms", "1"), /timed out|deadline/u);
  assert.deepEqual(tree(f.path("out")), before);
  ok(f.mprog("build", "-p", f.cfg));
  assert.notDeepEqual(tree(f.path("out")), before);
});

test("a timeout after native project selection reports the whole CLI budget, not just the remaining worker budget", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts"]));
  const app = f.write(
    "src/app.ts",
    'import {wait} from "./wait.tmacro" with {type:"macro"}; export const value=wait();',
  );
  f.write(
    "src/wait.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function wait():Quote<number>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000);return quote{1};}',
  );
  // Selection and planning share this deadline with the expansion worker.
  rejected(f.mprog("expand", app, "--timeout-ms", "6000"), /timed out after 6000 ms/iu);
});

test("a deadline reached during the last synchronous integrity check keeps the entire previous generation", async (t) => {
  const { publishProjectOutputs, readProjectOwnership } = await import(
    "../../src/project-publication.ts"
  );
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts"]));
  f.write("src/app.ts", "export const value=1;");
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const owner = readProjectOwnership(f.cfg);
  let checked = false;
  await assert.rejects(
    publishProjectOutputs(owner, {
      outDir: f.path("out"),
      mode: "full",
      files: [[f.path("out/app.js"), "export const value=2;"]],
      inputs: [f.path("src/app.ts")],
      revalidate: () => {
        checked = true;
      },
      beforeCommit: () => {
        assert.equal(checked, true);
        throw new Error("test deadline at final cutoff");
      },
    }),
    /deadline at final cutoff/u,
  );
  assert.deepEqual(tree(f.path("out")), before);
  assert.equal(readProjectOwnership(f.cfg).token, owner.token);
});
