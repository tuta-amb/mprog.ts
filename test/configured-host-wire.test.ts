import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { HostExecutableEvidence } from "../src/configured-host-loader.ts";
import { isReply, isRequest } from "../src/worker-protocol.ts";

const importer = join(tmpdir(), "host proof", "builder.tmacro");
const file = join(tmpdir(), "host proof", "helper.mjs");
const config = join(tmpdir(), "host proof", "tsconfig.json");
const revision = "a".repeat(64);
const evidence: HostExecutableEvidence = {
  files: [
    { path: file, revision: JSON.stringify([file, revision]) },
    { path: join(tmpdir(), "host proof", "package.json"), revision: null },
  ],
  resolutions: [
    { importer, specifier: "./helper.mjs", url: pathToFileURL(file).href, names: ["read"] },
    { importer: file, specifier: "node:fs", url: "node:fs" },
  ],
};

test("ordinary host executable observations are the same typed evidence on result and planner request", () => {
  const candidate = { revision, expanded: [[importer, ""]] };
  const result = (hostExecutable: unknown) => ({
    v: 1,
    kind: "configured-result",
    ...candidate,
    rounds: 1,
    hostExecutable,
  });
  const request = (hostExecutable: unknown) => ({
    v: 1,
    kind: "plan-configured",
    config,
    removedPaths: [],
    build: true,
    candidate: { ...candidate, hostExecutable },
  });
  assert.equal(isReply(result(evidence)), true);
  assert.equal(isRequest(request(evidence)), true);
  for (const names of [null, ["*"], ["", "n\0m"]]) {
    const selection = { ...evidence, resolutions: [{ ...evidence.resolutions[0], names }] };
    assert.equal(isReply(result(selection)), true);
    assert.equal(isRequest(request(selection)), true);
  }
  for (const malformed of [
    { ...evidence, files: [{ path: "relative.mjs", revision: null }] },
    { ...evidence, files: [{ path: file + "\0", revision: null }] },
    { ...evidence, files: [{ path: file, revision }] },
    { ...evidence, files: [evidence.files[0], evidence.files[0]] },
    { ...evidence, resolutions: [{ ...evidence.resolutions[0], names: ["read", "read"] }] },
    { ...evidence, resolutions: [{ ...evidence.resolutions[0], names: ["", ""] }] },
    { ...evidence, resolutions: [{ ...evidence.resolutions[0], names: [42] }] },
    { ...evidence, resolutions: [{ ...evidence.resolutions[0], names: [null] }] },
    { ...evidence, resolutions: [{ ...evidence.resolutions[1], names: null }] },
    { ...evidence, resolutions: [{ ...evidence.resolutions[1], names: ["read"] }] },
    { ...evidence, resolutions: [{ importer: "relative.tmacro", specifier: "x", url: "node:fs" }] },
    { ...evidence, resolutions: [{ importer, specifier: "", url: "node:fs" }] },
    { ...evidence, resolutions: [{ importer, specifier: "x", url: "node:unknown-builtin" }] },
    { ...evidence, resolutions: [{ importer, specifier: "x", url: "data:text/javascript,42" }] },
    {
      ...evidence,
      resolutions: [{ ...evidence.resolutions[0], url: `${evidence.resolutions[0].url}#other` }],
    },
    {
      ...evidence,
      resolutions: [evidence.resolutions[0], { ...evidence.resolutions[0], url: "node:fs" }],
    },
    { ...evidence, execute: "arbitrary action" },
  ]) {
    assert.equal(isReply(result(malformed)), false);
    assert.equal(isRequest(request(malformed)), false);
  }
});
