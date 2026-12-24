import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { openConfiguredProject } from "../../src/configured-native.ts";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const operations = (retain: boolean) =>
  `${meta} export function id<T>(x:Quote<T>):Quote<T>{return x;} export function drop<T>(x:Quote<T>):Quote<number>{return quote{${retain ? "(~{x},0)" : "0"}};}`;

test("configured result publication proofs retain native ownership with inherited external map roots", (t) => {
  const f = diskProject(t);
  const options = config(["src/app.ts", "src/ops.tmacro"], {
    sourceMap: true,
    lib: ["es2022", "dom"],
  });
  const inherited = {
    compilerOptions: {
      sourceRoot: "https://example.invalid/source/",
      mapRoot: "https://example.invalid/maps/",
      sourceMap: true,
    },
  };
  const appConfig = { ...options, extends: "./base.json" };
  f.write("base.json", inherited);
  f.write("tsconfig.json", config(["src/app.ts", "src/ops.tmacro"], { lib: ["es2022", "dom"] }));
  f.write("src/ops.tmacro", operations(true));
  const source =
    'import {id} from "./ops.tmacro" with {type:"macro"};\nconst π={fn(n:number){return n+1;}}; export const value=id(π);\nconsole.log(value.fn(5));\n';
  f.write("src/app.ts", source);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(ok(f.node(f.path("out/app.js"))).trim(), "6");
  f.write("tsconfig.json", appConfig);
  assert.match(ok(f.mprog("expand", f.path("src/app.ts"), "-p", f.cfg)), /const value/u);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const beforeReceipt = tree(f.path(".mprog"));
  assert.ok(before["app.js.map"]);
  assert.match(
    before["app.js"].toString(),
    /sourceMappingURL=https:\/\/example\.invalid\/maps\/app\.js\.map/u,
  );

  // A hosted mapRoot without a portable sourceRoot makes native TS point
  // at a private file: URL. Never publish those transformed bytes.
  f.write("base.json", {
    compilerOptions: { sourceMap: true, mapRoot: inherited.compilerOptions.mapRoot },
  });
  rejected(
    f.mprog("build", "-p", f.cfg),
    /source.?root|portab|absolute.*source|local.*(?:source|path|file)|file:/iu,
  );
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), beforeReceipt);
  f.write("base.json", inherited);
  f.write("tsconfig.json", {
    ...appConfig,
    compilerOptions: { ...appConfig.compilerOptions, noEmit: true },
  });
  ok(f.native("--noEmit"));
  using session = openConfiguredProject(f.cfg, []);
  using proof = session.open([], "authoring", true);
  const native = session.select(proof).program;
  const output = native.getDeclarationEmit([f.path("src/app.ts")]);
  assert.deepEqual(output.diagnostics, []);
  const encoded = [...output.outputFiles].find(([file]) => file.endsWith(".d.ts.map"));
  assert.ok(encoded, "native proof must emit its own declaration map");
  const [mapPath, { text }] = encoded;
  const map = JSON.parse(text);
  assert.equal(map.sourceRoot ?? "", "");
  assert.equal(map.sources.length, 1);
  assert.match(map.sources[0], /app\.ts$/u);
  const actual = native.getSourceFile(resolve(dirname(mapPath), map.sources[0]));
  assert.ok(actual, "proof sources must resolve locally in the selected native project");
  assert.equal(actual.path, native.getSourceFile(f.path("src/app.ts"))?.path);
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), beforeReceipt);
  assert.equal(readFileSync(f.path("src/app.ts"), "utf8"), source);
  assert.deepEqual(JSON.parse(readFileSync(f.path("base.json"), "utf8")), inherited);

  // Requesting JS maps does not request a JS product in declaration-only
  // mode. Retain previously published JS and JS maps, even when declaration
  // bytes change. A genuinely requested declaration map is composed below.
  f.write("src/app.ts", `${source}export const extra = 42 as const;\n`);
  f.write("tsconfig.json", {
    ...appConfig,
    compilerOptions: { ...appConfig.compilerOptions, emitDeclarationOnly: true },
  });
  ok(f.native("--outDir", f.path("stock-declarations")));
  assert.ok(!Object.keys(tree(f.path("stock-declarations"))).some((file) => file.endsWith(".map")));
  ok(f.mprog("build", "-p", f.cfg));
  const declarations = tree(f.path("out"));
  assert.equal(declarations["app.js"].toString(), before["app.js"].toString());
  assert.match(declarations["app.d.ts"].toString(), /extra: 42;/u);
  assert.deepEqual(declarations["app.js.map"], before["app.js.map"]);
  assert.equal(declarations["app.d.ts.map"], undefined);
  f.write(
    "tsconfig.json",
    config(["src/app.ts", "src/ops.tmacro"], {
      lib: ["es2022", "dom"],
      emitDeclarationOnly: true,
      inlineSourceMap: true,
      inlineSources: true,
    }),
  );
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(tree(f.path("out")), declarations);
  f.write("tsconfig.json", {
    ...appConfig,
    compilerOptions: {
      ...appConfig.compilerOptions,
      emitDeclarationOnly: true,
      declarationMap: true,
    },
  });
  ok(f.mprog("build", "-p", f.cfg));
  const mapped = tree(f.path("out"));
  assert.deepEqual(mapped["app.js"], before["app.js"]);
  assert.deepEqual(mapped["app.js.map"], before["app.js.map"]);
  assert.match(
    mapped["app.d.ts"].toString(),
    /sourceMappingURL=https:\/\/example\.invalid\/maps\/app\.d\.ts\.map/u,
  );
  assert.equal(
    JSON.parse(mapped["app.d.ts.map"].toString()).sourceRoot,
    inherited.compilerOptions.sourceRoot,
  );
  const receipt = tree(f.path(".mprog"));
  assert.equal(Object.keys(receipt).length, 1);
  const names = JSON.parse(Object.values(receipt)[0].toString()).files.map(
    ([file]: [string, string]) => file,
  );
  assert.deepEqual(names.sort(), ["app.d.ts", "app.d.ts.map", "app.js", "app.js.map"]);

  // A native options error, not a generic transformed-map refusal. Nothing
  // new may be written after this genuine failure, including the receipt.
  f.write("tsconfig.json", {
    ...appConfig,
    compilerOptions: { ...appConfig.compilerOptions, inlineSourceMap: true },
  });
  rejected(f.mprog("build", "-p", f.cfg), /TS5053|cannot be specified with/iu);
  assert.deepEqual(tree(f.path("out")), mapped);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});

test("configured final result selection reopens the authored native graph after removing macro roots", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts", "src/ops.tmacro"], { lib: ["es2022", "dom"] }));
  f.write("src/ops.tmacro", operations(true));
  f.write(
    "src/model.ts",
    `import {id,drop} from "./ops.tmacro" with {type:"macro"};
    const choices={idle:{pipeline:{read(n:number){return n+1;}}},active:{pipeline:{read(n:number){return n+20;}}}};
    let state:"idle"|"active"="idle";drop(state="active");
    const chosen=id(choices[state]);export const pipeline=chosen.pipeline;`,
  );
  f.write("src/app.ts", 'import {pipeline} from "./model.js";\nconsole.log(pipeline.read(5));');
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(ok(f.node(f.path("out/app.js"))).trim(), "25");
  const before = tree(f.path("out"));
  f.write("src/ops.tmacro", operations(false));
  rejected(f.mprog("build", "-p", f.cfg), /selected native method|native result|published/u);
  assert.deepEqual(tree(f.path("out")), before);
});
