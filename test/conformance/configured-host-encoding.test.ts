import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { runConfiguredBuild, runConfiguredPlan } from "../../src/build-worker.ts";
import { config, diskProject, inspect, ok, rejected, tree } from "../support/configured-project.ts";

function utf16(text: string, endian: "LE" | "BE") {
  const body = Buffer.from(text, "utf16le");
  return endian === "LE"
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), body])
    : Buffer.concat([Buffer.from([0xfe, 0xff]), body.swap16()]);
}

function fixture(t: Parameters<typeof diskProject>[0]) {
  const f = diskProject(t);
  const path = f.write("src/helpers/value.mts", "");
  f.write("src/helpers/base.mts", "export const base=41;");
  f.write(
    "src/build.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {value} from "./helpers/value.mjs";export function make():Quote<number>{return quote{~{value}}}',
  );
  f.write(
    "src/main.mts",
    'import {make} from "./build.tmacro" with {type:"macro"};export const n=make();',
  );
  f.write("tsconfig.json", config(["src/main.mts"], { rewriteRelativeImportExtensions: true }));
  const code =
    '// 🦊\r\nimport {base} from "./base.mts";\r\nexport enum Delta{One=1};export const value=base+Delta.One;';
  const run = (file: string, name: string) =>
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `import {${name}} from ${JSON.stringify(pathToFileURL(file).href)};console.log(${name});`,
      ),
    ).trim();
  return { f, path, code, run };
}

for (const endian of ["LE", "BE"] as const) {
  test(`ordinary authored native UTF-16${endian} build helpers run exact checked emit`, (t) => {
    const { f, path, code, run } = fixture(t);
    const bytes = utf16(code, endian);
    writeFileSync(path, bytes);
    ok(f.native("--noEmit"));
    assert.equal(
      inspect(f, (p) => p.program.getSourceFile(path)?.originalText),
      code,
    );
    ok(f.native("--outDir", f.path("stock")));
    assert.equal(run(f.path("stock/helpers/value.mjs"), "value"), "42");
    ok(f.mprog("build", "-p", f.cfg));
    assert.equal(run(f.path("out/main.mjs"), "n"), "42");
    assert.deepEqual(Object.keys(tree(f.path("out"))).sort(), [
      ".mprog-owner",
      "main.d.mts",
      "main.mjs",
    ]);
    assert.deepEqual(
      readFileSync(path),
      bytes,
      "the driver does not transcode the authored source",
    );
  });
}

test("changing only the UTF-16 byte order invalidates exact host evidence without replaying initializers", {
  timeout: 45_000,
}, async (t) => {
  const { f, path, code } = fixture(t);
  const marker = f.path("initializer-log");
  const text =
    code +
    `\r\ndeclare const process:{getBuiltinModule(name:"fs"):{appendFileSync(path:string,text:string):void}};process.getBuiltinModule("fs").appendFileSync(${JSON.stringify(marker)},"once\\n");`;
  const original = utf16(text, "LE");
  writeFileSync(path, original);
  const previous = f.write("out/previous.js", "previous good output");
  const admission = { config: f.cfg, removedPaths: [], build: true };
  const initial = await runConfiguredPlan(admission);
  assert.equal(initial.kind, "expansion");
  assert.equal(existsSync(marker), false);
  const candidate = await runConfiguredBuild({
    config: f.cfg,
    removedPaths: [],
    expectedRevision: initial.revision,
  });
  assert.equal(readFileSync(marker, "utf8"), "once\n");
  const physical = realpathSync.native(path);
  const entry = candidate.hostExecutable?.files.find(
    (file) => file.revision !== null && realpathSync.native(file.path) === physical,
  );
  assert.ok(entry?.revision);
  assert.equal(JSON.parse(entry.revision)[1], createHash("sha256").update(original).digest("hex"));
  const ready = await runConfiguredPlan({ ...admission, candidate });
  assert.equal(ready.kind, "ready");
  // The native decoded source, checker graph, and configured revision are
  // byte-for-byte identical in their text representation after transcoding.
  writeFileSync(path, utf16(text, "BE"));
  const current = await runConfiguredPlan(admission);
  assert.equal(current.kind, "expansion");
  assert.equal(current.revision, initial.revision);
  await assert.rejects(
    runConfiguredPlan({ ...admission, candidate }),
    /ordinary executable build dependency changed/u,
  );
  assert.equal(readFileSync(marker, "utf8"), "once\n");
  assert.equal(readFileSync(previous, "utf8"), "previous good output");
  assert.equal(existsSync(f.path("out/main.mjs")), false);
});

test("Node executable package bytes are not transcoded like checked TypeScript sources", (t) => {
  const { f, run } = fixture(t);
  const pkg = "node_modules/raw-host";
  f.write(`${pkg}/package.json`, {
    name: "raw-host",
    type: "module",
    exports: { types: "./index.d.ts", import: "./index.mjs" },
  });
  f.write(`${pkg}/index.d.ts`, "export declare const value:number;");
  const code = 'console.log("raw initializer");export const value=42;';
  const entry = f.write(`${pkg}/index.mjs`, code);
  f.write(
    "src/build.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {value} from "raw-host";export function make():Quote<number>{return quote{~{value}}}',
  );
  ok(f.native("--noEmit"));
  assert.equal(ok(f.mprog("build", "-p", f.cfg)).trim(), "raw initializer");
  assert.equal(run(f.path("out/main.mjs"), "n"), "42");
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  // The type owner is unchanged, but neither the native Node loader nor
  // mprog's nonexecuting native ESM linker may accept these executable bytes.
  writeFileSync(entry, utf16(code, "LE"));
  ok(f.native("--noEmit"));
  const native = f.node(
    "--input-type=module",
    "-e",
    `import ${JSON.stringify(pathToFileURL(entry).href)};`,
  );
  assert.notEqual(native.status, 0);
  assert.match(native.stderr, /SyntaxError/u);
  assert.doesNotMatch(native.stdout, /raw initializer/u);
  const failure = rejected(f.mprog("build", "-p", f.cfg), /native ESM link failed/u);
  assert.doesNotMatch(failure, /raw initializer/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});
