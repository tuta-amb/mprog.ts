import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { toRootedFilePath } from "typescript/path";
import { config, diskProject, ok } from "../support/configured-project.ts";

const worker = new URL("../../src/build-worker.ts", import.meta.url).href;
const planner = new URL("../../src/configured-project.ts", import.meta.url).href;
const imports = `import {runConfiguredBuild} from ${JSON.stringify(worker)};
import {planConfigured} from ${JSON.stringify(planner)};`;
const header = `import type {Quote} from "mprog.ts/meta";
declare const console:{log(text:string):void};
declare const process:{pid:number;send(value:unknown):void;stdout:{write(text:string):void};stderr:{write(text:string):void}};
`;

function fixture(
  t: TestContext,
  body: string,
  application = "export const value=[next(),next()];",
) {
  const f = diskProject(t);
  const authored = `import {next} from "./state.tmacro" with {type:"macro"};\r\n${application}`;
  const main = f.write("src/main.ts", authored);
  const macro = f.write("src/state.tmacro", header + body);
  f.write("tsconfig.json", config(["src/main.ts"]));
  const admission = { config: f.cfg, removedPaths: [], build: true };
  const setup = `const admission=${JSON.stringify(admission)};
const before=planConfigured(admission);
if(before.kind!=="expansion") throw Error("expected a native expansion request");
const request={config:admission.config,removedPaths:admission.removedPaths,expectedRevision:before.revision};`;
  return { f, authored, main, macro, setup };
}

test("configured worker returns physical checked source only and keeps supervisor stdout clean", {
  timeout: 45_000,
}, async (t) => {
  const { f, authored, main, setup } = fixture(
    t,
    `console.log("initializer");process.stdout.write("fd1-style log\\n");process.stderr.write("fd2-style log\\n");
let n=0; export function next():Quote<number>{const value=++n;return quote {~{value}};}`,
  );
  const result = f.node(
    "--input-type=module",
    "--eval",
    `${imports}\n${setup}
const candidate=await runConfiguredBuild(request,true);
const a=planConfigured(admission,candidate), b=planConfigured(admission,candidate);
if(a.kind!=="ready"||b.kind!=="ready") throw Error("no checked plan");
process.stdout.write(JSON.stringify({candidate,revision:before.revision,products:[...a.files],recheck:[...b.files]}));`,
  );
  const report = JSON.parse(ok(result)) as {
    candidate: { revision: string; expanded: [string, string][]; rounds: number };
    revision: string;
    products: [string, string][];
    recheck: [string, string][];
  };
  assert.equal(report.candidate.revision, report.revision);
  assert.ok(report.candidate.rounds > 0);
  assert.deepEqual(
    report.candidate.expanded.map(([file]) => file),
    [toRootedFilePath(main, undefined)],
  );
  assert.doesNotMatch(report.candidate.expanded[0][1], /\.tmacro|mprog\.ts|initializer/u);
  assert.deepEqual(report.products, report.recheck);
  for (const log of ["initializer", "fd1-style log", "fd2-style log"]) {
    assert.equal(result.stderr.split(/\r?\n/u).filter((line) => line === log).length, 1);
  }
  const js = new Map(report.products).get(toRootedFilePath(f.path("out/main.js"), undefined));
  assert.ok(js);
  assert.doesNotMatch(js, /\.tmacro|mprog\.ts/u);
  const app = await import(`data:text/javascript,${encodeURIComponent(js)}`);
  assert.deepEqual(app.value, [1, 2]);
  assert.equal(readFileSync(main, "utf8"), authored);
  assert.equal(existsSync(f.path("out")), false);
});

test("bad revision, unsupported root, and pre-abort are refused before configured builder initialization", {
  timeout: 45_000,
}, (t) => {
  const { f, setup } = fixture(
    t,
    'console.log("builder never runs");export function next():Quote<number>{return quote{1};}',
  );
  const result = f.node(
    "--input-type=module",
    "--eval",
    `${imports}\n${setup}
import {readFileSync,writeFileSync} from "node:fs";
const errors=[];
async function fail(options){try {await runConfiguredBuild(options,true); throw Error("unexpected success");} catch(e){errors.push(e.message);}}
await fail({...request,expectedRevision:"0".repeat(64)});
await fail({...request,signal:AbortSignal.abort()});
const cfg=JSON.parse(readFileSync(request.config,"utf8"));cfg.compilerOptions.noCheck=true;
writeFileSync(request.config,JSON.stringify(cfg));
await fail(request);
process.stdout.write(JSON.stringify(errors));`,
  );
  const errors = JSON.parse(ok(result)) as string[];
  assert.match(errors[0], /revision|changed/iu);
  assert.match(errors[1], /abort/iu);
  assert.match(errors[2], /noCheck/iu);
  assert.doesNotMatch(result.stderr, /builder never runs/u);
  assert.equal(existsSync(f.path("out")), false);
});

test("a result from the wrong worker profile or revision cannot reach the configured publisher", {
  timeout: 45_000,
}, async (t) => {
  for (const [message, expected] of [
    [{ v: 1, kind: "result", expanded: [], js: [], rounds: 0 }, /result profile/iu],
    [
      { v: 1, kind: "configured-result", revision: "0".repeat(64), expanded: [], rounds: 0 },
      /different project revision/iu,
    ],
  ] as const) {
    const { f, setup } = fixture(
      t,
      `export function next():Quote<number>{process.send(${JSON.stringify(message)});return quote{1};}`,
      "export const value=next();",
    );
    const result = f.node(
      "--input-type=module",
      "--eval",
      `${imports}\n${setup}
try{await runConfiguredBuild(request,true);throw Error("unexpected success");}
catch(e){process.stdout.write(e.message);}`,
    );
    assert.match(ok(result), expected);
    assert.equal(existsSync(f.path("out")), false);
  }
});

test("configured worker abort interrupts an observed synchronous builder on an independent IPC supervisor", {
  timeout: 40_000,
}, async (t) => {
  const { f, setup } = fixture(
    t,
    `export function next():Quote<number>{process.stderr.write("ENTERED:"+process.pid+"\\n");
const until=Date.now()+20000;const gate=new Int32Array(new SharedArrayBuffer(4));
while(Date.now()<until){Atomics.wait(gate,0,0,20);}throw Error("builder watchdog expired");}`,
    "export const value=next();",
  );
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `${imports}\n${setup}
const controller=new AbortController();
process.on("message",m=>{if(m==="cancel")controller.abort();});
try{await runConfiguredBuild({...request,signal:controller.signal,timeoutMs:30000},true);throw Error("unexpected success");}
catch(e){process.stdout.write(e.message);}
finally{process.disconnect?.();}`,
    ],
    { cwd: f.elsewhere, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true },
  );
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    await closed;
  });
  let stderr = "";
  let stdout = "";
  let interrupted = false;
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
    if (!interrupted && /ENTERED:\d+\n/u.test(stderr)) {
      interrupted = true;
      child.send("cancel");
    }
  });
  child.stdout?.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
  });
  const [status, signal] = await closed;
  assert.equal(status, 0, stderr);
  assert.equal(signal, null);
  assert.ok(interrupted, stderr);
  assert.match(stdout, /build aborted/iu);
  assert.match(stdout, /main\.ts/u);
  assert.doesNotMatch(stdout, /watchdog|unexpected success/u);
  assert.equal(existsSync(f.path("out")), false);
});
