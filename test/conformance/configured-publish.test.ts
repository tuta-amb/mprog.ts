import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { SourceMap, type SourceMapPayload } from "node:module";
import { relative } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { toRootedFilePath } from "typescript/path";
import {
  config,
  type DiskProject,
  diskProject,
  inspect,
  ok,
  options,
  rejected,
  tree,
} from "../support/configured-project.ts";

function ordinary(t: TestContext) {
  const f = diskProject(t);
  f.write("package.json", { type: "module" });
  const base = {
    ...options,
    rootDir: "../src",
    outDir: "../out",
    paths: { "@model": ["../src/model.ts"] },
    sourceMap: true,
    declarationMap: true,
    noEmitOnError: false,
  };
  f.write("settings/base.json", { compilerOptions: base });
  f.write("tsconfig.json", {
    extends: "./settings/base.json",
    files: ["src/main.ts", "src/separate.ts"],
    include: [],
  });
  f.write("src/model.ts", "export interface Row {value:number}");
  f.write("src/helper.ts", "export const two=2;");
  f.write(
    "src/main.ts",
    'import type {Row} from "@model";import {two} from "./helper.js";export const answer:Row={value:two*21};',
  );
  f.write("src/separate.ts", "export const separate=1;");
  f.write("src/excluded.ts", 'export const bad:never="excluded";');
  return { f, base };
}
function exported(f: DiskProject, file: string, key: string) {
  const url = JSON.stringify(pathToFileURL(f.path(file)).href);
  return f.node(
    "--input-type=module",
    "-e",
    `console.log(JSON.stringify((await import(${url}))[${JSON.stringify(key)}]))`,
  );
}

test("configured publication: macro-free parity, validation-only noEmit and rollback of a late root error", (t) => {
  const { f: reference } = ordinary(t);
  const { f, base } = ordinary(t);
  ok(reference.native());
  const expected = tree(reference.path("out"));
  assert.equal(Object.keys(expected).length, 16, "four sources, JS/declarations and both maps");
  assert.deepEqual(JSON.parse(ok(exported(reference, "out/main.js", "answer"))), { value: 42 });
  reference.write("src/separate.ts", 'export const separate:number="wrong";');
  const native = reference.native();
  assert.match(native.stdout + native.stderr, /TS2322/u);
  assert.notDeepEqual(
    readFileSync(reference.path("out/separate.js")),
    expected["separate.js"],
    "native can emit erroneous input; mprog must not",
  );
  ok(f.mprog("build", "-p", f.cfg));
  const actual = tree(f.path("out"));
  const nativeArtifacts = Object.keys(actual).filter((n) =>
    /\.(?:[cm]?js|d\.[cm]?ts|map)$/u.test(n),
  );
  assert.deepEqual(nativeArtifacts.sort(), Object.keys(expected).sort());
  for (const [name, bytes] of Object.entries(expected)) {
    assert.deepEqual(actual[name], bytes, name);
  }
  f.write("out/users-note.txt", "not owned");
  const good = tree(f.path("out"));
  f.write("settings/base.json", { compilerOptions: { ...base, noEmit: true } });
  f.write("src/separate.ts", "export const separate=2;");
  ok(f.mprog("build", "-p", f.root));
  assert.deepEqual(tree(f.path("out")), good);
  f.write("settings/base.json", { compilerOptions: base });
  f.write("src/separate.ts", 'export const separate:number="wrong";');
  const message = rejected(f.mprog("build", "-p", f.cfg), /2322/u);
  assert.match(message, /separate\.ts/u);
  assert.deepEqual(tree(f.path("out")), good);
});

const solo =
  'import type {Quote} from "mprog.ts/meta";export function one():Quote<number>{return quote {1};}';
test("native control: a macro-only authored project is valid, while an authored empty root list is not", (t) => {
  const f = diskProject(t);
  f.write("src/solo.tmacro", solo);
  f.write("tsconfig.json", config(["src/solo.tmacro"]));
  ok(f.native());
  const names = Object.keys(tree(f.path("out")));
  assert.ok(names.some((n) => n.endsWith(".d.tmacro.ts")));
  assert.ok(names.every((n) => n.includes(".tmacro")));
  f.write(
    "src/solo.tmacro",
    solo.replace("return quote", 'const wrong:number="wrong"; return quote'),
  );
  assert.match(f.native("--noEmit").stdout, /2322/u);
  f.write("tsconfig.json", config([]));
  assert.match(f.native("--noEmit").stdout, /18002/u);
});

test("configured publication: a valid macro-only project reconciles zero app artifacts, not a fake TS18002", (t) => {
  const f = diskProject(t);
  const macro = "src/solo.tmacro";
  f.write(macro, solo);
  f.write("src/app.ts", "export const value=42;");
  f.write("tsconfig.json", config(["src/app.ts", macro]));
  ok(f.mprog("build", "-p", f.cfg));
  f.write("out/not-owned.txt", "keep");
  const old = tree(f.path("out"));
  assert.ok(old["app.js"] && old["app.d.ts"]);
  f.write("tsconfig.json", config([macro]));
  ok(f.native("--noEmit"));
  ok(f.mprog("check", "-p", f.cfg));
  assert.deepEqual(tree(f.path("out")), old);
  f.write("tsconfig.json", config([macro], { emitDeclarationOnly: true }));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(readFileSync(f.path("out/app.js")), old["app.js"]);
  assert.equal(existsSync(f.path("out/app.d.ts")), false);
  f.write("tsconfig.json", config([macro]));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(existsSync(f.path("out/app.js")), false);
  assert.equal(readFileSync(f.path("out/not-owned.txt"), "utf8"), "keep");
  assert.ok(!Object.keys(tree(f.path("out"))).some((k) => k.includes(".tmacro")));
  f.write("tsconfig.json", config([]));
  rejected(f.mprog("check", "-p", f.cfg), /18002/u);
});

function previousOutput(t: TestContext) {
  const f = diskProject(t);
  const { outDir: _outDir, ...noOut } = options;
  const select = (override: object) =>
    f.write("tsconfig.json", { compilerOptions: { ...noOut, ...override }, include: ["**/*.ts"] });
  select({ outDir: "dist1" });
  const former = f.write("src/former.ts", "export {}; declare global { type Yesterday=number; }");
  f.write("vendor/dist1/ambient.d.ts", "declare type ExternalToday=number;");
  f.write("src/main.ts", "export const answer=2;");
  function next() {
    renameSync(former, `${former}.saved`);
    f.write("src/main.ts", "const value:Yesterday=2; export const answer:ExternalToday=value;");
  }
  return { f, select, next };
}

test("native control: replacing outDir, or dropping it for noEmit, makes yesterday's declarations roots", (t) => {
  const { f, select, next } = previousOutput(t);
  ok(f.native());
  next();
  const old = f.path("dist1/former.d.ts");
  for (const mode of [{ outDir: "dist2" }, { noEmit: true }]) {
    select(mode);
    ok(f.native("--noEmit"));
    assert.ok(
      inspect(f, (p) => p.parsedCommandLine.fileNames.includes(toRootedFilePath(old, undefined))),
    );
    renameSync(old, `${old}.saved`);
    try {
      const cold = f.native("--noEmit");
      assert.notEqual(cold.status, 0);
      assert.match(cold.stdout + cold.stderr, /2304[^\n]*Yesterday/u);
      assert.doesNotMatch(cold.stdout + cold.stderr, /cannot find name ['"]ExternalToday/iu);
    } finally {
      renameSync(`${old}.saved`, old);
    }
  }
});

test("configured publication: changing outDir cannot admit a retired private type or retire another root", (t) => {
  const { f, select, next } = previousOutput(t);
  ok(f.mprog("build", "-p", f.cfg));
  next();
  const prior = tree(f.path("dist1"));
  select({ outDir: "dist2" });
  rejected(f.mprog("build", "-p", f.cfg), /dist1|dist2|relocat|output root/iu);
  assert.equal(existsSync(f.path("dist2")), false);
  select({ noEmit: true });
  const check = rejected(f.mprog("check", "-p", f.cfg), /2304[^\n]*Yesterday/u);
  assert.doesNotMatch(check, /cannot find name ['"]ExternalToday/iu);
  assert.deepEqual(tree(f.path("dist1")), prior);
});

function scopeCase(t: TestContext) {
  const f = diskProject(t);
  f.write("package.json", { type: "commonjs" });
  f.write("src/package.json", { type: "module" });
  f.write("src/helper.ts", "export const payload=17;");
  f.write(
    "src/metadata.mts",
    'import meta from "./package.json" with {type:"json"};export const format=meta.type;',
  );
  f.write("src/app.mts", 'export {payload} from "./helper.js";');
  f.write(
    "src/use.tmacro",
    'import type {Quote} from "mprog.ts/meta";import {payload} from "./helper.js";export function get():Quote<number>{return quote {payload};}',
  );
  const select = (metadata: boolean) =>
    f.write(
      "tsconfig.json",
      config(metadata ? ["src/app.mts", "src/metadata.mts"] : ["src/app.mts"], {
        resolveJsonModule: true,
      }),
    );
  select(true);
  return { f, select };
}

test("native control: native-copied JSON is loader metadata; retiring it breaks the same JS", (t) => {
  const { f, select } = scopeCase(t);
  ok(f.native());
  const initial = tree(f.path("out"));
  assert.ok(initial["package.json"]);
  select(false);
  inspect(f, (p) => {
    const planned = [...p.program.emitToString().outputFiles.keys()];
    assert.ok(!planned.some((n) => n.endsWith("/out/package.json")));
    assert.ok(planned.some((n) => n.endsWith("/out/helper.js")));
  });
  ok(f.native());
  for (const k of ["helper.js", "app.mjs"]) {
    assert.deepEqual(readFileSync(f.path(`out/${k}`)), initial[k]);
  }
  assert.equal(ok(exported(f, "out/app.mjs", "payload")).trim(), "17");
  renameSync(f.path("out/package.json"), f.path("retired-package-json.saved"));
  const post = exported(f, "out/app.mjs", "payload");
  assert.notEqual(post.status, 0);
  assert.match(post.stderr, /CommonJS|Named export|Unexpected token/u);
});

test("configured publication: a transported helper cannot rely on last generation's retiring package scope", (t) => {
  const { f, select } = scopeCase(t);
  ok(f.mprog("build", "-p", f.root));
  const good = tree(f.path("out"));
  assert.ok(good["package.json"]);
  assert.equal(ok(exported(f, "out/app.mjs", "payload")).trim(), "17");
  select(false);
  f.write(
    "src/app.mts",
    'import {get} from "./use.tmacro" with {type:"macro"}; export const payload=get();',
  );
  const message = rejected(
    f.mprog("build", "-p", f.cfg),
    /format|scope|package\.json|CommonJS|transport|runtime (?:link|identity)/iu,
  );
  assert.match(message, /helper|use\.tmacro|app\.mts/u);
  assert.deepEqual(tree(f.path("out")), good);
});

function position(text: string, needle: string) {
  const start = text.indexOf(needle);
  assert.ok(start >= 0, needle);
  const lines = text.slice(0, start).split("\n");
  return { line: lines.length - 1, col: lines.at(-1)?.length ?? 0 };
}
function originalInline(f: DiskProject, source: string) {
  const js = readFileSync(f.path("out/main.js"), "utf8");
  const encoded = js.match(/sourceMappingURL=data:application\/json;[^\s,]*base64,([^\s]+)/u)?.[1];
  assert.ok(encoded, "expected an inline source map");
  const map = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SourceMapPayload;
  const jsUri = pathToFileURL(f.path("out/main.js"));
  const base = map.sourceRoot ? new URL(map.sourceRoot.replace(/\/?$/u, "/"), jsUri) : jsUri;
  const authoredFile = (value: string, from: URL) => {
    const uri = new URL(value, from);
    return (
      uri.protocol === "file:" &&
      !uri.search &&
      !uri.hash &&
      relative(fileURLToPath(uri), f.path("src/main.ts")) === ""
    );
  };
  const src = map.sources.findIndex((name) => name !== null && authoredFile(name, base));
  assert.notEqual(src, -1);
  assert.equal(map.sourcesContent[src], source);
  const emitted = position(js, '"copied"');
  const authored = position(source, '"copied"');
  const hit = new SourceMap(map).findEntry(emitted.line, emitted.col);
  assert.ok("originalLine" in hit);
  assert.ok(
    authoredFile(hit.originalSource, base) || authoredFile(hit.originalSource, jsUri),
    "the token must map to the caller, not a different file at matching coordinates",
  );
  assert.equal(hit.originalLine, authored.line);
  assert.equal(hit.originalColumn, authored.col);
}
function inlineCase(t: TestContext) {
  const f = diskProject(t);
  f.write(
    "src/one.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function one():Quote<number>{return quote {1};}',
  );
  const source = [
    'import {one} from "./one.tmacro" with {type:"macro"};',
    "// 🦊 followed by CRLF",
    "export const n = one();",
    'export const prefix = "🦊"; export const tag = "copied";',
    "",
  ].join("\r\n");
  f.write("src/main.ts", source);
  const select = (maps: boolean) =>
    f.write(
      "tsconfig.json",
      config(["src/main.ts"], maps ? { inlineSourceMap: true, inlineSources: true } : {}),
    );
  return { f, source, select };
}

test("native control: inline sources and a copied token use original UTF-16 positions", (t) => {
  const { f, source, select } = inlineCase(t);
  select(true);
  ok(f.native());
  originalInline(f, source);
});
test("configured publication: inline maps describe authored text/positions, or the unsupported transform preserves the previous tree", (t) => {
  const { f, source, select } = inlineCase(t);
  select(false);
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(ok(exported(f, "out/main.js", "n")).trim(), "1");
  const good = tree(f.path("out"));
  select(true);
  const mapped = f.mprog("build", "-p", f.cfg);
  if (mapped.status !== 0) {
    rejected(mapped, /inlineSourceMap|inlineSourc|source.?map/iu);
    assert.deepEqual(tree(f.path("out")), good);
    return;
  }
  originalInline(f, source);
  assert.equal(ok(exported(f, "out/main.js", "n")).trim(), "1");
});
