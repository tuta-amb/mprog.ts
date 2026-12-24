import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { compileProject } from "../src/api.ts";
import * as wire from "../src/worker-protocol.ts";

const config = join(tmpdir(), "configured worker", "tsconfig.json");
const app = join(tmpdir(), "configured worker", "main.ts");
const retired = join(tmpdir(), "configured worker", "out", "old.d.ts");
const revision = "a".repeat(64);

test("configured worker requests are separate from closed file-table requests", () => {
  const request = {
    v: 1,
    kind: "run-configured",
    config,
    removedPaths: [retired],
    expectedRevision: revision,
    maxRounds: 12,
  };
  assert.equal(wire.isConfiguredRun(request), true);
  assert.equal(wire.isRun(request), false);
  for (const malformed of [
    { ...request, config: "tsconfig.json" },
    { ...request, removedPaths: [retired, retired] },
    { ...request, removedPaths: ["out/old.d.ts"] },
    { ...request, expectedRevision: "missing" },
    { ...request, maxRounds: 1025 },
    { ...request, files: [[app, ""]] },
  ]) {
    assert.equal(wire.isConfiguredRun(malformed), false);
  }
});

test("configured terminal data contains only revision, physical expanded sources and rounds", () => {
  const result = {
    v: 1,
    kind: "configured-result",
    revision,
    expanded: [[app, "/* 🦊 */\r\nexport const n=42;\n"]],
    rounds: 1,
  };
  assert.equal(wire.isReply(result), true);
  for (const malformed of [
    { ...result, revision: "old" },
    { ...result, expanded: [["main.ts", ""]] },
    {
      ...result,
      expanded: [
        [app, "a"],
        [app, "b"],
      ],
    },
    { ...result, rounds: -1 },
    { ...result, js: [[app, ""]] },
  ]) {
    assert.equal(wire.isReply(malformed), false);
  }
});

test("runtime observations in a configured terminal have a fixed native-proof schema", () => {
  const proof = {
    at: "main.ts:1:1",
    exportName: "value",
    importer: app,
    origin: config,
    originalSpecifier: "./helper.js",
    specifier: "./helper.js",
    url: pathToFileURL(retired).href,
    local: true,
    observations: [
      { path: retired, revision: null },
      { path: config, revision: JSON.stringify([config, revision]) },
    ],
  };
  const result = { v: 1, kind: "configured-result", revision, expanded: [[app, ""]], rounds: 1 };
  const withProof = (p: unknown) => ({ ...result, runtimeProofs: [p] });
  assert.equal(wire.isReply(withProof(proof)), true);
  for (const name of ["", "n\0m"]) {
    assert.equal(wire.isReply(withProof({ ...proof, exportName: name })), true);
  }
  const conditional = { declaration: config, conditions: ["development"] };
  assert.equal(wire.isReply(withProof({ ...proof, local: false, conditional })), true);
  assert.equal(
    wire.isReply(withProof({ ...proof, local: false, conditional: { conditions: [] } })),
    true,
  );
  for (const malformed of [
    { ...proof, exportName: 17 },
    { ...proof, conditional },
    { ...proof, local: false },
    { ...proof, local: false, conditional: { ...conditional, declaration: "relative.tmacro" } },
    { ...proof, local: false, conditional: { ...conditional, conditions: [17] } },
    { ...proof, local: false, conditional: { ...conditional, execute: true } },
    { ...proof, url: "node:fs" },
    { ...proof, url: `${proof.url}#stale` },
    { ...proof, importer: "main.ts" },
    { ...proof, observations: [{ path: "relative", revision }] },
    { ...proof, observations: [{ path: retired, revision: "incorrect" }] },
    { ...proof, observations: [{ path: retired, revision }] },
    {
      ...proof,
      observations: [{ path: retired, revision: JSON.stringify(["relative", revision]) }],
    },
    {
      ...proof,
      observations: [
        { path: retired, revision: null },
        { path: retired, revision: null },
      ],
    },
    { ...proof, action: "execute" },
  ]) {
    assert.equal(wire.isReply(withProof(malformed)), false);
  }
});

test("the closed API refuses a well-formed configured terminal", { timeout: 20_000 }, async () => {
  const forged = { v: 1, kind: "configured-result", revision, expanded: [[app, ""]], rounds: 1 };
  assert.equal(wire.isReply(forged), true, "this exercises the profile, not malformed JSON");
  await assert.rejects(
    compileProject({
      entry: "main.ts",
      files: {
        "main.ts": 'import {next} from "./op.tmacro" with {type:"macro"};export const n=next();',
        "op.tmacro": `import type {Quote} from "mprog.ts/meta";declare const process:{send(v:unknown):void};export function next():Quote<number>{process.send(${JSON.stringify(forged)});return quote{1};}`,
      },
    }),
    /result profile/iu,
  );
});

test("only the configured worker adds the native parent-relative ESM resolution flag", () => {
  const argv = ["--inspect=0", "-C", "qa=west", "--import", "preload.mjs"];
  assert.deepEqual(wire.workerArguments(argv), ["--conditions=qa=west"]);
  assert.deepEqual(wire.workerArguments(argv, true), [
    "--conditions=qa=west",
    "--experimental-import-meta-resolve",
  ]);
  assert.throws(() => wire.workerArguments(["--config-file=flags.json"], true), /config/iu);
});
