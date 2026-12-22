import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
