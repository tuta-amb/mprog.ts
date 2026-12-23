import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileProject } from "../src/api.ts";
import { isReply, isRequest } from "../src/worker-protocol.ts";

const entry = join(tmpdir(), "native discovery", "src", "main.ts");
const config = join(tmpdir(), "native discovery", "tsconfig.json");

test("discovery protocol transports an absolute lexical entry and its native config only", () => {
  const request = { v: 1, kind: "discover-configured", entry };
  assert.equal(isRequest(request), true);
  for (const malformed of [
    { ...request, entry: "main.ts" },
    { ...request, config },
    { ...request, candidate: [] },
  ]) {
    assert.equal(isRequest(malformed), false);
  }
  const reply = { v: 1, kind: "configured-discovery", entry, config };
  assert.equal(isReply(reply), true);
  for (const malformed of [
    { ...reply, entry: "main.ts" },
    { ...reply, config: "tsconfig.json" },
    { ...reply, config: null },
    { ...reply, files: [] },
  ]) {
    assert.equal(isReply(malformed), false);
  }
});

test("a closed build cannot accept a valid discovery-only terminal", {
  timeout: 20_000,
}, async () => {
  const forged = { v: 1, kind: "configured-discovery", entry, config };
  assert.equal(isReply(forged), true);
  await assert.rejects(
    compileProject({
      entry: "main.ts",
      files: {
        "main.ts": 'import {m} from "./m.tmacro" with {type:"macro"};export const n=m();',
        "m.tmacro": `import type {Quote} from "mprog.ts/meta";declare const process:{send(v:unknown):void};export function m():Quote<number>{process.send(${JSON.stringify(forged)});return quote{1};}`,
      },
    }),
    /result profile/iu,
  );
});
