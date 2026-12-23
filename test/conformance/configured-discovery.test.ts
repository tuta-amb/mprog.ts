import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { test } from "node:test";
import { toRootedFilePath } from "typescript/path";
import { API } from "typescript/sync";
import { discoverConfiguredProject } from "../../src/build-worker.ts";
import { config, diskProject, ok } from "../support/configured-project.ts";

const workerURL = new URL("../../src/build-worker.ts", import.meta.url).href;
const mapperURL = new URL("../../dist/mapper.js", import.meta.url).href;
const imports = `import {discoverConfiguredProject,runConfiguredPlan,runConfiguredBuild} from ${JSON.stringify(workerURL)};`;

function nativeDefault(cwd: string, file: string) {
  using api = new API({ cwd, runExternalCode: true });
  using snapshot = api.createSnapshot({ openFiles: [file], ensurePrograms: true });
  return snapshot.getDefaultProjectForFile(file)?.configFileName;
}

test("positional discovery matches native nearest configuration, including inferred despite explicit parent ownership", {
  timeout: 40_000,
}, (t) => {
  const f = diskProject(t);
  const excluded = f.write("src/main.ts", "export const onlyParent=1;");
  const included = f.write("src/other.ts", "export const child=2;");
  const absent = f.write("src/absent.ts", "export const inferred=3;");
  const parent = f.write("tsconfig.json", config(["src/main.ts", "src/other.ts"]));
  const child = f.write("src/tsconfig.json", {
    files: ["other.ts"],
    include: [],
    compilerOptions: { strict: true, types: [], noEmit: true },
  });
  assert.equal(nativeDefault(f.elsewhere, excluded), undefined);
  assert.equal(nativeDefault(f.elsewhere, absent), undefined);
  assert.equal(nativeDefault(f.elsewhere, included), toRootedFilePath(child, undefined));
  // Explicit native project selection can still own the excluded file. This
  // does not authorize the default-project search to substitute that parent.
  using api = new API({ cwd: f.elsewhere });
  using selected = api.createSnapshot({ openProjects: [parent], ensurePrograms: true });
  assert.ok(selected.getConfiguredProject(parent)?.program.getSourceFile(excluded));
  const missing = f.path("src/not-on-disk.ts");
  const run = f.node(
    "--input-type=module",
    "--eval",
    `${imports}
const outputs=[];for(const path of ${JSON.stringify([included, excluded, absent, missing])}){
  try{outputs.push({config:await discoverConfiguredProject(path)});}
  catch(e){outputs.push({error:e.message});}
}
process.stdout.write(JSON.stringify(outputs));`,
  );
  const outputs = JSON.parse(ok(run)) as ({ config: string } | { error: string })[];
  assert.deepEqual(outputs[0], { config: toRootedFilePath(child, undefined) });
  for (const item of outputs.slice(1, 3)) {
    assert.ok("error" in item);
    assert.match(item.error, /no native configured default project/iu);
    assert.match(item.error, /-p.*--root/u);
  }
  assert.ok("error" in outputs[3]);
  assert.match(outputs[3].error, /source file does not exist/iu);
  assert.equal(existsSync(f.path("out")), false);
});

test("native file discovery preserves the lexical configured project of a directory symlink", {
  timeout: 30_000,
}, async (t) => {
  const f = diskProject(t);
  f.write("physical/base.json", { compilerOptions: { strict: false, types: [], noEmit: true } });
  f.write("lexical/base.json", { compilerOptions: { strict: true, types: [], noEmit: true } });
  f.write("physical/project/tsconfig.json", { extends: "../base.json", files: ["main.ts"] });
  f.write("physical/project/main.ts", "export function bad(x){return x;}");
  mkdirSync(f.path("lexical"), { recursive: true });
  symlinkSync(
    f.path("physical/project"),
    f.path("lexical/project"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const entry = f.path("lexical/project/main.ts");
  const actual = nativeDefault(f.elsewhere, entry);
  assert.ok(actual, "the native project service should configure the opened lexical file");
  assert.equal(await discoverConfiguredProject(entry), actual);
  assert.equal(existsSync(f.path("out")), false);
});

test("discovery and subsequent native plan rechecks never replay a configured builder", {
  timeout: 45_000,
}, async (t) => {
  const f = diskProject(t);
  const source = 'import {m} from "./m.tmacro" with {type:"macro"};export const value=[m(),m()];';
  const entry = f.write("src/main.ts", source);
  f.write(
    "src/m.tmacro",
    'import type {Quote} from "mprog.ts/meta";declare const console:{log(text:string):void};console.log("initializer");let n=0;export function m():Quote<number>{const value=++n;return quote{~{value}};}',
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  const result = f.node(
    "--input-type=module",
    "--eval",
    `${imports}
const config=await discoverConfiguredProject(${JSON.stringify(entry)});
const request={config,entry:${JSON.stringify(entry)},removedPaths:[],build:true};
const first=await runConfiguredPlan(request);
if(first.kind!=="expansion")throw Error("expected selected native project");
const candidate=await runConfiguredBuild({config,removedPaths:[],expectedRevision:first.revision},true);
const final=await runConfiguredPlan({...request,candidate});
if(final.kind!=="ready")throw Error("expected one checked plan");
process.stdout.write(JSON.stringify({config,expanded:final.expanded,js:final.files.get(${JSON.stringify(toRootedFilePath(f.path("out/main.js"), undefined))})}));`,
  );
  const output = JSON.parse(ok(result)) as { config: string; expanded: string; js: string };
  assert.equal(output.config, toRootedFilePath(f.cfg, undefined));
  assert.doesNotMatch(output.expanded, /\.tmacro|mprog\.ts/u);
  assert.ok(output.js);
  const app = await import(`data:text/javascript,${encodeURIComponent(output.js)}`);
  assert.deepEqual(app.value, [1, 2]);
  assert.equal(result.stderr.split(/\r?\n/u).filter((line) => line === "initializer").length, 1);
  assert.equal(readFileSync(entry, "utf8"), source);
  assert.equal(existsSync(f.path("out")), false);
});

test("default selection obeys pre-abort and its own remaining deadline during native startup", {
  timeout: 25_000,
}, async (t) => {
  const f = diskProject(t);
  const entry = f.write(
    "src/main.ts",
    'import {m} from "./m.tmacro" with {type:"macro"};export const n=m();',
  );
  f.write(
    "src/m.tmacro",
    'import type {Quote} from "mprog.ts/meta";throw Error("builder must not run during discovery");export function m():Quote<number>{return quote{1};}',
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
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
    `import {writeFileSync} from "node:fs";import {serveMapper} from ${JSON.stringify(mapperURL)};
writeFileSync(${JSON.stringify(entered)},"started");Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25000);
writeFileSync(${JSON.stringify(released)},"unexpected release");serveMapper();`,
  );
  await assert.rejects(
    discoverConfiguredProject(entry, { signal: AbortSignal.abort() }),
    /abort/iu,
  );
  assert.equal(existsSync(entered), false);
  // Native mapper startup has its own 5s timeout. The outer remaining budget
  // must win whether startup or the native mapper consumes that interval.
  await assert.rejects(discoverConfiguredProject(entry, { timeoutMs: 3_500 }), /timed out/iu);
  assert.equal(existsSync(released), false);
  assert.equal(existsSync(f.path("out")), false);
});
