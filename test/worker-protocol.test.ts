import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileProject } from "../src/api.ts";
import { createPhaseReporter, workerArguments } from "../src/worker-protocol.ts";

test("a backpressured progress send retains just the first and latest observations", {
  timeout: 10_000,
}, async (t) => {
  const peer = spawn(
    process.execPath,
    [
      "--eval",
      `let seen=[]; process.on("message", message=>{
    if (message === "done") {process.send(seen,()=>process.disconnect());return;}
    seen.push(message.site.macro);
  });`,
    ],
    { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true },
  );
  const closed = once(peer, "close");
  t.after(async () => {
    if (peer.exitCode === null && peer.signalCode === null) {
      peer.kill();
    }
    await closed;
  });
  let pressured = false;
  const sends: string[] = [];
  const progress = createPhaseReporter(
    (site) =>
      new Promise<void>((ok, fail) => {
        assert.ok(site);
        sends.push(site.macro);
        // Cross a real IPC high-water mark, not a mocked process.send(). A false
        // result still submitted this frame: it must not be sent again.
        const immediate = peer.send({ site, padding: "x".repeat(1024 * 1024) }, (err) =>
          err ? fail(err) : ok(),
        );
        if (!immediate) {
          pressured = true;
        }
      }),
  );
  const site = { file: "main.ts", line: 1, column: 1, macro: "outer" };
  const drain = progress(site);
  for (let i = 0; i < 1000; i++) {
    assert.equal(progress({ ...site, macro: String(i) }), drain);
  }
  await drain;
  assert.equal(pressured, true);
  assert.deepEqual(sends, ["outer", "999"]);
  const seen = once(peer, "message");
  peer.send("done");
  assert.deepEqual((await seen)[0], sends);
  assert.equal((await closed)[0], 0);
});

test("launcher conditions are opaque and repeatable; source/inspector arguments are not replayed", () => {
  assert.deepEqual(
    workerArguments([
      "--inspect=0",
      "-e",
      "--conditions=notAnOption",
      "-C",
      "qa=west",
      "--conditions",
      "one",
      "--conditions=two",
    ]),
    ["--conditions=qa=west", "--conditions=one", "--conditions=two"],
  );
  assert.deepEqual(workerArguments(["-p", "--conditions=dev", "-C", "x=y"]), [
    "--conditions=dev",
    "--conditions=x=y",
  ]);
  assert.deepEqual(workerArguments(["--print", "2+2", "--conditions=dev"]), ["--conditions=dev"]);
  assert.throws(() => workerArguments(["--print", "--config-file=flags.json"]), /config/iu);
  const builtin = [
    "--no-addons",
    "--addons",
    "--no-require-module",
    "--require-module",
    "--no-experimental-require-module",
    "--experimental_require_module",
    "--preserve-symlinks",
    "--no-preserve-symlinks",
  ];
  assert.deepEqual(workerArguments(builtin), builtin);
  assert.throws(() => workerArguments(["--experimental-default-config-file"]), /config/iu);
  assert.throws(() => workerArguments(["--config-file=flags.json"]), /config/iu);
});

function body(source: string) {
  return {
    entry: "main.ts",
    files: {
      "main.ts": 'import {value} from "./op.tmacro" with {type:"macro"}; export default value();',
      "op.tmacro": `import type {Quote} from "mprog.ts/meta"; ${source}`,
    },
  };
}

test("worker exit without a result fails closed; an unrelated build can follow", {
  timeout: 25_000,
}, async () => {
  await assert.rejects(
    compileProject(
      body(
        "declare const process:{exit(code:number):never}; export function value(): Quote<number> { return process.exit(0); }",
      ),
    ),
    /worker.*(?:exit|clos|result|repl)/iu,
  );
  assert.match(
    (await compileProject(body("export function value():Quote<number>{return quote {42};}"))).js[
      "main.js"
    ],
    /42/u,
  );
});

test("a forgotten interval cannot hold a successful dedicated worker alive", {
  timeout: 25_000,
}, async () => {
  const options = {
    ...body(
      "declare function setInterval(fn:()=>void,ms:number):unknown; export function value():Quote<number>{setInterval(()=>{},1000);return quote {42};}",
    ),
    timeoutMs: 12_000,
  };
  assert.match((await compileProject(options)).js["main.js"], /42/u);
});

test("a nonzero worker exit discards a completed result", { timeout: 20_000 }, async () => {
  await assert.rejects(
    compileProject(
      body(
        "declare const process:{exitCode:number}; export function value():Quote<number>{process.exitCode=17;return quote {42};}",
      ),
    ),
    /worker.*(?:exit|clos).*(?:17)/iu,
  );
});

test("malformed or duplicate worker messages cannot publish an unchecked result", {
  timeout: 25_000,
}, async () => {
  for (const message of [
    { unexpected: true },
    { v: 1, kind: "result", rounds: 0, js: [["main.js", "throw Error()"]], expanded: [] },
  ]) {
    await assert.rejects(
      compileProject(
        body(
          `declare const process:{send(v:unknown):void}; export function value():Quote<number>{process.send(${JSON.stringify(message)});return quote {42};}`,
        ),
      ),
      /invalid|duplicate|protocol/iu,
    );
  }
});

test("a structural signal that cannot register never strands an idle worker", () => {
  // Run from a separate supervisor so this test also detects a live handle
  // after rejection; the bounded launcher closes its IPC on failure.
  const api = new URL("../src/api.ts", import.meta.url).href;
  const p = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import assert from 'node:assert/strict'; import {compileProject} from ${JSON.stringify(api)};
    const registered=new Set();
    const signal={aborted:false,addEventListener(type,fn){registered.add(fn);throw Error('registration failed')},removeEventListener(type,fn){registered.delete(fn)}};
    await assert.rejects(compileProject({entry:'a.ts',files:{'a.ts':'export const a=1'},signal}),/registration failed/);
    assert.equal(registered.size,0); process.stdout.write('rejected');`,
    ],
    { timeout: 6000, windowsHide: true, encoding: "utf8" },
  );
  assert.ifError(p.error);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout, "rejected");
});

test("public worker delivers original UTF-16 primary and related diagnostic spans", {
  timeout: 20_000,
}, async () => {
  const input = body(
    "/* 🌱 */\r\nconst data = 2;\r\nexport function value():Quote<number>{return quote {data + 1};}",
  );
  const { compileProject: inProcess } = await import("../src/compiler.ts");
  const { MacroDefinitionError } = await import("../src/definition-diagnostic.ts");
  const reference = await inProcess(input).then(
    () => undefined,
    (err: unknown) => err,
  );
  assert.ok(reference instanceof MacroDefinitionError);
  assert.ok(
    reference.diagnostics.some(
      (d) =>
        d.related.length && input.files["op.tmacro"].slice(d.start, d.start + d.length) === "data",
    ),
  );
  await assert.rejects(compileProject(input), (actual: unknown) => {
    assert.ok(actual instanceof MacroDefinitionError);
    assert.equal(actual.message, reference.message);
    assert.deepEqual(actual.diagnostics, reference.diagnostics);
    return true;
  });
});

test("a lost IPC channel stops the worker rather than waiting for its deadline", {
  timeout: 20_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mprog ipc close "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }));
  const entered = join(dir, "entered");
  const escaped = join(dir, "escaped");
  const opts =
    body(`declare const process:{getBuiltinModule(n:"node:fs"):{writeFileSync(path:string,text:string):void};once(event:"disconnect",cb:()=>void):void;disconnect():void};
    export function value():Quote<number>{
      const fs=process.getBuiltinModule("node:fs");fs.writeFileSync(${JSON.stringify(entered)},"");
      process.once("disconnect",()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2500);fs.writeFileSync(${JSON.stringify(escaped)},"");});
      process.disconnect();return quote {42};
    }`);
  await assert.rejects(compileProject(opts), /worker.*(?:disconnect|clos)/iu);
  assert.equal(existsSync(entered), true);
  assert.equal(existsSync(escaped), false, "the disconnected worker continued its own work");
});

test("a supervisor's own IPC channel never becomes the compiler worker protocol", {
  timeout: 20_000,
}, async () => {
  const api = new URL("../src/api.ts", import.meta.url).href;
  const parent = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    const {compileProject}=await import(${JSON.stringify(api)});
    const {rounds,js}=await compileProject({entry:'app.ts',files:{'app.ts':'export default 42;'}});
    const {default:value}=await import('data:text/javascript,'+encodeURIComponent(js['app.js']));
    process.send({rounds,value},()=>process.disconnect());`,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 15_000, windowsHide: true },
  );
  const replies: unknown[] = [];
  parent.on("message", (msg: unknown) => replies.push(msg));
  assert.equal((await once(parent, "close"))[0], 0);
  assert.deepEqual(replies, [{ rounds: 0, value: 42 }]);
});
