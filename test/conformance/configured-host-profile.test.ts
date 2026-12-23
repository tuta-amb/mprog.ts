import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config, diskProject, ok, tree } from "../support/configured-project.ts";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

// Each condition truthfully describes its own JS. Neither a lying .d.ts nor
// relying on undeclared input types can explain a value from the wrong one.
test("a host package's actual custom conditions must match its checked TS edition before initialization", (t) => {
  const f = diskProject(t);
  f.write(
    "src/app.ts",
    'import {pick} from "./builder.tmacro" with{type:"macro"};export const value=pick();',
  );
  const marker = f.path("initialized");
  f.write("node_modules/typed-edition/package.json", {
    name: "typed-edition",
    version: "1.0.0",
    type: "module",
    exports: {
      ".": {
        development: { types: "./dev.d.ts", import: "./dev.mjs" },
        default: { types: "./prod.d.ts", import: "./prod.mjs" },
      },
    },
  });
  for (const [edition, n] of [
    ["dev", 42],
    ["prod", 13],
  ] as const) {
    f.write(`node_modules/typed-edition/${edition}.d.ts`, `export declare function branch():${n};`);
    f.write(
      `node_modules/typed-edition/${edition}.mjs`,
      `import {appendFileSync} from "node:fs";appendFileSync(${JSON.stringify(marker)},"${edition}\\n");export function branch(){return ${n}}`,
    );
  }
  let marks = "";
  for (const [typeConditions, n, edition] of [
    [[], 13, "prod"],
    [["development"], 42, "dev"],
  ] as const) {
    f.write("tsconfig.json", config(["src/app.ts"], { customConditions: typeConditions }));
    f.write(
      "src/builder.tmacro",
      `import type {Quote} from "mprog.ts/meta";import {branch} from "typed-edition";export function pick():Quote<number>{const n:${n}=branch();return quote{~{n}};}`,
    );
    ok(f.native("--noEmit"));
    const flags = typeConditions.map((c) => `--conditions=${c}`);
    ok(f.node(...flags, cli, "build", "-p", f.cfg));
    marks += `${edition}\n`;
    assert.equal(readFileSync(marker, "utf8"), marks);
    const product = pathToFileURL(f.path("out/app.js")).href;
    assert.equal(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `console.log((await import(${JSON.stringify(product)})).value)`,
        ),
      ).trim(),
      String(n),
    );
    const previous = tree(f.path("out"));
    const mismatch = f.node(
      ...(flags.length ? [] : ["--conditions=development"]),
      cli,
      "build",
      "-p",
      f.cfg,
    );
    assert.notEqual(
      mismatch.status,
      0,
      "different truthful package editions cannot supply one typed builder",
    );
    assert.match(mismatch.stderr, /condition.*configured|configured.*condition/iu);
    assert.equal(readFileSync(marker, "utf8"), marks, "the wrong package must not initialize");
    assert.deepEqual(tree(f.path("out")), previous);
  }
});

test("a fresh planner cannot renew a host executable proof under different conditions even when the URL does not change", {
  timeout: 45_000,
}, (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts"], { customConditions: ["development"] }));
  f.write(
    "src/app.ts",
    'import {pick} from "./builder.tmacro" with{type:"macro"};export const value=pick();',
  );
  f.write(
    "src/builder.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {branch} from "stable-url";export function pick():Quote<number>{return quote{~{branch()}};}',
  );
  f.write("node_modules/stable-url/package.json", {
    name: "stable-url",
    type: "module",
    version: "1.0.0",
    exports: { ".": { types: "./index.d.ts", import: "./index.mjs" } },
  });
  f.write("node_modules/stable-url/index.d.ts", "export declare function branch():number;");
  const marker = f.path("one-demand");
  f.write(
    "node_modules/stable-url/index.mjs",
    `import {appendFileSync} from "node:fs";appendFileSync(${JSON.stringify(marker)},"once\\n");export function branch(){return 42;}`,
  );
  const worker = new URL("../../src/build-worker.ts", import.meta.url).href;
  const opts = { config: f.cfg, build: true, removedPaths: [] };
  const r = f.node(
    "--input-type=module",
    "-e",
    `import {runConfiguredBuild,runConfiguredPlan} from ${JSON.stringify(worker)};
process.env.NODE_OPTIONS='--conditions=development'; const req=${JSON.stringify(opts)};
const initial=await runConfiguredPlan(req);const candidate=await runConfiguredBuild({config:req.config,removedPaths:req.removedPaths,expectedRevision:initial.revision});
if((await runConfiguredPlan({...req,candidate})).kind!=='ready')throw Error('matching host proof must pass');
delete process.env.NODE_OPTIONS;try{await runConfiguredPlan({...req,candidate});console.log('unexpected success')}catch(e){console.log(String(e))}`,
  );
  assert.match(ok(r), /condition.*configured|configured.*condition/iu);
  assert.equal(readFileSync(marker, "utf8"), "once\n");
  assert.equal(existsSync(f.path("out")), false);
});
