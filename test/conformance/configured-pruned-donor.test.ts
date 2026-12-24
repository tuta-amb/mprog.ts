import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { SourceMap, type SourceMapPayload } from "node:module";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runConfiguredBuild, runConfiguredPlan } from "../../src/build-worker.ts";
import { openConfiguredProject } from "../../src/configured-native.ts";
import { config, diskProject, ok } from "../support/configured-project.ts";

const donorText = [
  'import { save } from "./ops.tmacro" with {type:"macro"};',
  'export const saved = save((fail: boolean) => { /*🦊*/ if (fail) throw new Error("pruned donor"); return 71753; });',
  "export type Tag = string;",
  "",
].join("\r\n");
const receiverText = [
  'import { recall } from "./ops.tmacro" with {type:"macro"};',
  'export const run = recall<import("./a-donor.mjs").Tag>();',
  "",
].join("\n");
function fixture(t: TestContext, maps = false) {
  const f = diskProject(t);
  f.write(
    "src/ops.tmacro",
    `import type {Quote} from "mprog.ts/meta";
declare const console:{log(s:string):void};
let held:Quote<(fail:boolean)=>number>|undefined;
export function save(x:Quote<(fail:boolean)=>number>):Quote<number>{
  console.log("save once"); held=x; return quote{0};
}
export function recall<T>():Quote<(fail:boolean)=>number>{
  console.log("recall once"); if(!held)throw Error("missing capture");return held;
}`,
  );
  const donor = f.write("src/a-donor.mts", donorText);
  const receiver = f.write("src/z-main.mts", receiverText);
  // Only the otherwise unused type argument makes the donor an original native member.
  f.write(
    "tsconfig.json",
    config(["src/z-main.mts"], { declaration: false, sourceMap: maps, inlineSources: maps }),
  );
  return { f, donor, receiver };
}

for (const maps of [false, true]) {
  test(`a saved capture outlives its type-only donor, without rooting or emitting it (sourceMap=${maps})`, (t) => {
    const { f, donor } = fixture(t, maps);
    const log = ok(f.mprog("build", "-p", f.cfg));
    assert.deepEqual(log.trim().split(/\r?\n/u), ["save once", "recall once"]);
    for (const name of ["a-donor.mjs", "a-donor.mjs.map"]) {
      assert.equal(existsSync(f.path(`out/${name}`)), false);
    }
    const product = f.path("out/z-main.mjs");
    const url = pathToFileURL(product).href;
    const load = `import {run} from ${JSON.stringify(url)};`;
    assert.equal(
      ok(f.node("--input-type=module", "-e", `${load}console.log(run(false));`)).trim(),
      "71753",
    );
    if (!maps) {
      return;
    }
    const mapPath = `${product}.map`;
    const payload: SourceMapPayload = JSON.parse(readFileSync(mapPath, "utf8"));
    const js = readFileSync(product, "utf8");
    const start = js.indexOf("71753");
    assert.notEqual(start, -1);
    const before = js.slice(0, start).split("\n");
    const hit = new SourceMap(payload).findEntry(before.length - 1, before.at(-1)?.length ?? 0);
    assert.ok("generatedLine" in hit);
    assert.deepEqual(
      [hit.generatedLine, hit.generatedColumn],
      [before.length - 1, before.at(-1)?.length],
    );
    assert.equal(hit.originalLine, 1);
    assert.equal(hit.originalColumn, donorText.split("\r\n")[1].indexOf("71753"));
    assert.equal(
      realpathSync.native(fileURLToPath(new URL(hit.originalSource, pathToFileURL(mapPath)))),
      realpathSync.native(donor),
    );
    assert.deepEqual(payload.sourcesContent, [receiverText, donorText]);
    const thrown = f.node("--enable-source-maps", "--input-type=module", "-e", `${load}run(true);`);
    assert.notEqual(thrown.status, 0);
    const frame = thrown.stderr.split("\n").find((s) => s.trimStart().startsWith("at "));
    const spot = frame && /\((.+):(\d+):(\d+)\)$/u.exec(frame);
    assert.ok(spot, thrown.stderr);
    const path = spot[1].startsWith("file:") ? fileURLToPath(spot[1]) : spot[1];
    assert.equal(realpathSync.native(path), realpathSync.native(donor));
    assert.deepEqual(
      [Number(spot[2]), Number(spot[3])],
      [2, donorText.split("\r\n")[1].indexOf("new Error") + 1],
    );
  });
}

test("fresh planning still requires the original donor row, but native final membership and output do not", async (t) => {
  const { f, donor, receiver } = fixture(t);
  const request = { config: f.cfg, removedPaths: [], build: true };
  const initial = await runConfiguredPlan(request);
  assert.equal(initial.kind, "expansion");
  const result = await runConfiguredBuild({
    config: f.cfg,
    removedPaths: [],
    expectedRevision: initial.revision,
  });
  using session = openConfiguredProject(f.cfg, []);
  const before = session.base.program;
  const a = before.getSourceFile(donor)?.fileName;
  const z = before.getSourceFile(receiver)?.fileName;
  assert.ok(a && z);
  assert.deepEqual(before.getRootFileNames(), [z]);
  assert.deepEqual(result.expanded.map(([n]) => n).sort(), [a, z].sort());
  using final = session.open(result.expanded, "application");
  const after = session.select(final).program;
  assert.deepEqual(after.getRootFileNames(), [z]);
  assert.equal(after.getSourceFile(a), undefined);
  assert.deepEqual(
    [...after.emitToString().outputFiles.values()].map((v) => v.sourceFileName),
    [z],
  );
  await assert.rejects(
    runConfiguredPlan({
      ...request,
      candidate: { ...result, expanded: result.expanded.filter(([n]) => n !== a) },
    }),
    /exactly the selected application sources/u,
  );
});
