import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as wire from "../src/worker-protocol.ts";

const config = join(tmpdir(), "planner wire", "tsconfig.json");
const app = join(tmpdir(), "planner wire", "src", "main.ts");
const outDir = join(tmpdir(), "planner wire", "out");
const product = join(outDir, "main.js");
const revision = "a".repeat(64);

test("planner requests carry a selected config and optional original-revision source candidate, never a callback", () => {
  const request = {
    v: 1,
    kind: "plan-configured",
    config,
    removedPaths: [product],
    entry: app,
    build: true,
  };
  assert.equal(wire.isRequest(request), true);
  assert.equal(wire.isConfiguredRun(request), false);
  const candidate = { revision, expanded: [[app, "/* 🦊 */\r\nexport const n=42;\n"]] };
  assert.equal(wire.isRequest({ ...request, candidate }), true);
  for (const malformed of [
    { ...request, config: "tsconfig.json" },
    { ...request, entry: "main.ts" },
    { ...request, removedPaths: [product, product] },
    { ...request, build: "yes" },
    { ...request, verifyOutputRoot: "function" },
    { ...request, candidate: { ...candidate, revision: "" } },
    {
      ...request,
      candidate: {
        ...candidate,
        expanded: [
          [app, ""],
          [app, ""],
        ],
      },
    },
    { ...request, candidate: { ...candidate, expanded: [["main.ts", ""]] } },
    { ...request, candidate: { ...candidate, runtimeProofs: [{ unknown: true }] } },
    { ...request, candidate: { ...candidate, rounds: 1 } },
  ]) {
    assert.equal(wire.isRequest(malformed), false);
  }
});

test("planner replies transport only native admission or ready product metadata", () => {
  const admission = {
    kind: "expansion",
    revision,
    inputs: [config, app],
    outDir,
    noEmit: false,
    declarationOnly: false,
  };
  const ready = {
    ...admission,
    kind: "ready",
    files: [[product, "export const n=42;\n"]],
    expanded: "export const n=42;",
  };
  const reply = (plan: unknown) => ({ v: 1, kind: "configured-plan", plan });
  assert.equal(wire.isReply(reply(admission)), true);
  assert.equal(wire.isReply(reply(ready)), true);
  assert.equal(wire.isReply(reply({ ...ready, revision: "", noEmit: true, files: [] })), true);
  for (const malformed of [
    { ...admission, revision: "" },
    { ...admission, inputs: [config, config] },
    { ...admission, inputs: ["relative.ts"] },
    { ...admission, outDir: "out" },
    { ...admission, files: [[product, ""]] },
    {
      ...ready,
      files: [
        [product, ""],
        [product, "duplicate"],
      ],
    },
    { ...ready, files: [["main.js", ""]] },
    { ...ready, noEmit: true },
    { ...ready, expanded: 123 },
    { ...ready, runtimeHandle: "native" },
  ]) {
    assert.equal(wire.isReply(reply(malformed)), false);
  }
});

test("the planner's reply must belong to its particular native operation", () => {
  const request: wire.ConfiguredPlanRun = {
    v: 1,
    kind: "plan-configured",
    config,
    removedPaths: [],
    build: true,
    entry: app,
  };
  const admission = {
    kind: "expansion" as const,
    revision,
    inputs: [config, app],
    outDir,
    noEmit: false,
    declarationOnly: false,
  };
  const ready = {
    ...admission,
    kind: "ready" as const,
    files: [[product, ""]] as [string, string][],
    expanded: "export const n=42;",
  };
  const final = {
    ...request,
    candidate: { revision, expanded: [[app, ""]] as [string, string][] },
  };
  assert.equal(wire.matchesConfiguredPlan(request, admission), true);
  assert.equal(wire.matchesConfiguredPlan(final, ready), true);
  assert.equal(wire.matchesConfiguredPlan(final, admission), false);
  assert.equal(wire.matchesConfiguredPlan(final, { ...ready, revision: "b".repeat(64) }), false);
  assert.equal(wire.matchesConfiguredPlan(request, { ...ready, outDir: undefined }), false);
  assert.equal(wire.matchesConfiguredPlan({ ...request, build: false }, ready), false);
  assert.equal(wire.matchesConfiguredPlan(request, { ...ready, expanded: undefined }), false);
  assert.equal(wire.matchesConfiguredPlan({ ...request, entry: undefined }, ready), false);
});
