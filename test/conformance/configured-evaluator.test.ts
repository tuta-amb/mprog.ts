import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { toRootedFilePath } from "typescript/path";
import { evaluateConfigured } from "../../src/configured-expand.ts";
import { planConfigured } from "../../src/configured-project.ts";
import { config, diskProject, ok } from "../support/configured-project.ts";

test("the physical configured caller and real package builder share one program and one module instance per evaluation", async (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts"]));
  f.write("node_modules/stateful/package.json", {
    name: "stateful",
    version: "1.0.0",
    type: "module",
    exports: { "./first": "./body.tmacro", "./second": "./body.tmacro" },
  });
  const body =
    'import type {Quote} from "mprog.ts/meta"; let count=0; export function next():Quote<number>{const n=++count;return quote {~{n}};}';
  f.write("node_modules/stateful/body.tmacro", body);
  const authored =
    'import {next as a} from "stateful/first" with {type:"macro"}; import {next as b} from "stateful/second" with {type:"macro"}; export const value=[a(),b()];';
  const main = f.write("src/main.ts", authored);
  const admission = { config: f.cfg, removedPaths: [], build: true };
  const before = planConfigured(admission);
  assert.ok(before.kind === "expansion");
  const request = { config: f.cfg, removedPaths: [], expectedRevision: before.revision };
  const result = await evaluateConfigured(request, async () => {});
  assert.ok(result.rounds > 0);
  const ready = planConfigured(admission, result);
  assert.ok(ready.kind === "ready");
  const emitted = ready.files.get(toRootedFilePath(f.path("out/main.js"), undefined));
  assert.ok(emitted);
  assert.doesNotMatch(emitted, /stateful|\.tmacro|mprog\.ts/u);
  const url = `data:text/javascript,${encodeURIComponent(emitted)}`;
  assert.deepEqual(
    JSON.parse(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `console.log(JSON.stringify((await import(${JSON.stringify(url)})).value))`,
        ),
      ),
    ),
    [1, 2],
  );
  assert.equal(readFileSync(main, "utf8"), authored);
  f.write("node_modules/stateful/body.tmacro", body.replace("let count=0", "let count=20"));
  await assert.rejects(
    evaluateConfigured(request, async () => {}),
    /revision|changed/u,
  );
});

test("public configured commands isolate builder logs, preserve exact application output and never rerun a builder to publish", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts"], { lib: ["es2022", "dom"] }));
  f.write(
    "src/maker.tmacro",
    'import type {Quote} from "mprog.ts/meta"; console.log("builder initialized"); export function one():Quote<number>{return quote {42};}',
  );
  const main = f.write(
    "src/main.ts",
    'import {one} from "./maker.tmacro" with {type:"macro"}; export const result=one();',
  );
  const expanded = f.mprog(
    "expand",
    main,
    "-p",
    f.cfg,
    "--max-rounds",
    "2",
    "--timeout-ms",
    "40000",
  );
  const source = ok(expanded);
  assert.doesNotMatch(source, /builder initialized|\.tmacro/u);
  assert.match(source, /42/u);
  assert.equal(expanded.stderr.match(/builder initialized/gu)?.length, 1);
  const built = f.mprog("build", "-p", f.cfg);
  assert.equal(ok(built).match(/builder initialized/gu)?.length, 1);
  const product = readFileSync(f.path("out/main.js"), "utf8");
  assert.doesNotMatch(product, /mprog|\.tmacro/u);
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(`data:text/javascript,${encodeURIComponent(product)}`)})).result)`,
      ),
    ).trim(),
    "42",
  );
});
