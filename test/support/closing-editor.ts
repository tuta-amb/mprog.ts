// Lifecycle fault control, not a substitute for the real editor acceptance tests.
// This peer cannot exit cleanly until the client flushes "exit" AND ends stdin.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node.js";

const rpc = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);
const exitRequested = new Promise<void>((resolve) => rpc.onNotification("exit", () => resolve()));
const eof = new Promise<void>((resolve) => process.stdin.once("end", resolve));
rpc.onRequest("initialize", () => ({ capabilities: {} }));
rpc.onRequest("shutdown", () => {
  if (process.argv[2] === "refuse-shutdown") {
    throw new Error("controlled shutdown refusal");
  }
  return null;
});
rpc.listen();
// Even a broken client must not strand the negative-control process in CI.
const watchdog = setTimeout(() => process.exit(73), 4000);
await Promise.all([exitRequested, eof]);
clearTimeout(watchdog);
writeFileSync(join(process.cwd(), "teardown"), "exit + EOF");
rpc.dispose();
process.exitCode = Number(process.argv[2]);
if (process.exitCode === 1) {
  // An arbitrary process may print the same text as TS. It must still fail.
  process.stderr.write("context canceled\n");
}
