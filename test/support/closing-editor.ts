// Lifecycle fault controls, not substitutes for the real editor acceptance tests.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node.js";

async function runPeer(mode: string) {
  const rpc = createMessageConnection(
    new StreamMessageReader(process.stdin),
    new StreamMessageWriter(process.stdout),
  );
  const exitRequested = new Promise<void>((resolve) => rpc.onNotification("exit", () => resolve()));
  const eof = new Promise<void>((resolve) => process.stdin.once("end", resolve));
  rpc.onRequest("initialize", () => ({ capabilities: {} }));
  rpc.onRequest("shutdown", async () => {
    if (mode === "refuse-shutdown") {
      throw new Error("controlled shutdown refusal");
    }
    if (mode === "late-ack") {
      // A slow but valid project/mapper close exceeds the old five-second
      // deadline for *all* shutdown phases combined.
      await delay(5500);
    }
    return null;
  });
  rpc.listen();
  await Promise.all([exitRequested, eof]);
  if (mode === "linger-after-exit") {
    await delay(15_000);
  }
  if (mode === "leave-pipes-open") {
    // The server itself exits. A second process inherits its stdout/stderr
    // until the test releases it, exactly the case 'exit' alone cannot cover.
    spawn(process.execPath, [process.argv[1], "pipe-holder"], {
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
    }).unref();
  }
  writeFileSync("teardown", "exit + EOF");
  rpc.dispose();
  process.exitCode = Number(mode) || 0;
  if (process.exitCode === 1) {
    // An arbitrary process can print the same text as TS. It must still fail.
    process.stderr.write("context canceled\n");
  }
}

// Even a broken client must not strand a fault-control process in CI.
const watchdog = setTimeout(() => process.exit(73), 20_000);
if (process.argv[2] === "pipe-holder") {
  while (!existsSync("release-pipes")) {
    await delay(20);
  }
  writeFileSync("pipes-released", "done");
} else {
  await runPeer(process.argv[2]);
}
clearTimeout(watchdog);
