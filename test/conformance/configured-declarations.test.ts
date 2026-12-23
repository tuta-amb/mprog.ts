import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { verifyStandaloneDeclarations } from "../../src/configured-declarations.ts";
import {
  config,
  type DiskProject,
  diskProject,
  inspect,
  ok,
} from "../support/configured-project.ts";

function dual(t: TestContext, authored: string) {
  const f = diskProject(t);
  f.write("node_modules/dual/package.json", {
    name: "dual",
    version: "1.0.0",
    type: "module",
    exports: { ".": { types: "./define.tmacro", import: "./runtime.js" } },
  });
  f.write(
    "node_modules/dual/define.tmacro",
    'import type {Quote} from "mprog.ts/meta";throw Error("type source cannot execute");export function make():Quote<number>{return quote {1};}',
  );
  f.write(
    "node_modules/dual/runtime.js",
    'throw Error("runtime cannot execute during proof");export function make(){return 42;}',
  );
  const main = f.write("src/main.ts", authored);
  f.write("tsconfig.json", config(["src/main.ts"]));
  return { f, main };
}

function verify(f: DiskProject, removed: readonly string[] = []) {
  return inspect(f, (p) => {
    const emit = p.program.emitToString();
    verifyStandaloneDeclarations(p, emit, removed, `${f.path("src/main.ts")}:1:1`);
    return emit;
  });
}

test("a real ordinary conditional package can yield a mapper-free standalone primitive declaration", (t) => {
  const source = 'import {make} from "dual";export const answer:number=make();';
  const { f, main } = dual(t, source);
  ok(f.native("--noEmit"));
  const emitted = verify(f);
  const dts = [...emitted.outputFiles].find(([name]) => name.endsWith("/out/main.d.ts"));
  assert.ok(dts);
  assert.equal(dts[1].text, "export declare const answer: number;\n");
  assert.equal(readFileSync(main, "utf8"), source);
  assert.equal(existsSync(f.path("out")), false);
});

for (const authored of [
  'export {make} from "dual";',
  'export type Fn=typeof import("dual").make;',
  'import type {make} from "dual";export type Fn=typeof make;',
]) {
  test(`native mapped authoring alone cannot certify the downstream declaration of ${authored}`, (t) => {
    const { f } = dual(t, authored);
    ok(f.native("--noEmit"));
    assert.throws(() => verify(f), /standalone declaration|compile-only|TS2307|TS7016/iu);
    assert.equal(existsSync(f.path("out")), false);
  });
}

test("a downstream runtime declaration fallback cannot silently replace the mapped author ABI", (t) => {
  const { f } = dual(t, 'import type {make} from "dual";export type Leaked=typeof make;');
  f.write("node_modules/dual/runtime.d.ts", "export function make(): string;");
  f.write(
    "src/main.ts",
    'import type {make} from "dual";export type Leaked=typeof make;const proof:(fn:Leaked)=>number=fn=>fn();',
  );
  ok(f.native("--noEmit"));
  const emitted = inspect(f, (p) => p.program.emitToString());
  const main = [...emitted.outputFiles].find(([path]) => path.endsWith("/out/main.d.ts"));
  assert.ok(main);
  assert.match(main[1].text, /typeof make/u);
  assert.throws(() => verify(f), /mapped|compile-only|declaration identity/iu);
});

test("a declaration retaining a mapped owner is not certified merely by a same-shaped ordinary fallback", (t) => {
  const { f } = dual(t, 'export type Fn=typeof import("dual").make;');
  f.write("node_modules/dual/runtime.d.ts", "export function make(): number;");
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /mapped|compile-only|declaration identity/iu);
});

test("a different ordinary subpath of the same physical package is not a mapped declaration edge", (t) => {
  const { f } = dual(
    t,
    'import {make} from "dual";export const answer:number=make();export type Fn=typeof import("dual/ordinary").other;',
  );
  f.write("node_modules/dual/package.json", {
    name: "dual",
    version: "1.0.0",
    type: "module",
    exports: {
      ".": { types: "./define.tmacro", import: "./runtime.js" },
      "./ordinary": "./ordinary.d.ts",
    },
  });
  f.write("node_modules/dual/runtime.d.ts", "export function make(): string;");
  f.write("node_modules/dual/ordinary.d.ts", "export function other(): number;");
  ok(f.native("--noEmit"));
  verify(f);
});

test("a transitive public declaration cannot hide a native mapped-to-ordinary fallback", (t) => {
  const { f } = dual(
    t,
    'import type {Fn} from "public-types";export type API=Fn;const proof:(fn:Fn)=>number=fn=>fn();',
  );
  f.write("node_modules/dual/runtime.d.ts", "export function make(): string;");
  f.write("node_modules/public-types/package.json", {
    name: "public-types",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./index.d.ts" },
  });
  f.write("node_modules/public-types/index.d.ts", 'export type Fn=typeof import("dual").make;');
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /mapped|compile-only|declaration identity/iu);
});

test("an emitted declaration cannot switch ordinary physical package instances either", (t) => {
  const { f } = dual(
    t,
    'import {make} from "dual";export const answer:number=make();import type {Public} from "ordinary";export type API=Public;const witness:API="author";',
  );
  const pkg = {
    name: "ordinary",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./index.d.ts" },
  };
  f.write("src/node_modules/ordinary/package.json", pkg);
  f.write("src/node_modules/ordinary/index.d.ts", 'export type Public="author";');
  f.write("out/node_modules/ordinary/package.json", pkg);
  f.write("out/node_modules/ordinary/index.d.ts", 'export type Public="consumer";');
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /ordinary.*declaration identity|ordinary.*different physical/iu);
});

test("an author-local type alias cannot become a different external declaration after emission", (t) => {
  const { f } = dual(
    t,
    'import {make} from "dual";export const answer:number=make();import type {Public} from "public-shape";export type API=Public;const witness:API="author";',
  );
  f.write("src/private.ts", 'export type Public="author";');
  f.write("node_modules/public-shape/package.json", {
    name: "public-shape",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./index.d.ts" },
  });
  f.write("node_modules/public-shape/index.d.ts", 'export type Public="consumer";');
  f.write(
    "tsconfig.json",
    config(["src/main.ts"], { paths: { "public-shape": ["./src/private.ts"] } }),
  );
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /public-shape.*declaration identity/iu);
});

test("a retained local type uses its actual native emitted declaration producer in both output modes", (t) => {
  const { f } = dual(
    t,
    'import {make} from "dual";export const answer:number=make();import type {Public} from "./private.js";export type API=Public;const witness:API="author";',
  );
  const source = f.write("src/private.ts", 'export type Public="author";');
  ok(f.native("--noEmit"));
  for (const declarationOnly of [false, true]) {
    f.write(
      "tsconfig.json",
      config(["src/main.ts", "src/private.ts"], { emitDeclarationOnly: declarationOnly }),
    );
    const result = verify(f);
    const declaration = [...result.outputFiles].find(([name]) =>
      name.endsWith("/out/private.d.ts"),
    );
    assert.ok(declaration);
    assert.ok(declaration[1].sourceFileName?.endsWith("/src/private.ts"));
    assert.match(declaration[1].text, /author/u);
    assert.equal(readFileSync(source, "utf8"), 'export type Public="author";');
  }
  assert.equal(existsSync(f.path("out")), false);
});

test("native declaration-directory package mode cannot erase an original local owner", (t) => {
  const { f } = dual(
    t,
    'import {make} from "dual";export const answer:number=make();import type {Public} from "public-shape";export type API=Public;const witness:API="author";',
  );
  f.write("src/private.ts", 'export type Public="author";');
  f.write("node_modules/public-shape/package.json", {
    name: "public-shape",
    version: "1.0.0",
    type: "module",
    exports: { ".": { import: "./esm.d.mts", require: "./cjs.d.cts" } },
  });
  f.write("node_modules/public-shape/esm.d.mts", 'export type Public="consumer-esm";');
  f.write("node_modules/public-shape/cjs.d.cts", 'export type Public="consumer-cjs";');
  f.write("types/package.json", { type: "commonjs" });
  f.write(
    "tsconfig.json",
    config(["src/main.ts"], {
      declarationDir: "types",
      paths: { "public-shape": ["./src/private.ts"] },
    }),
  );
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /public-shape.*declaration identity/iu);
});

test("a local declaration can retain the same native producer when its output package mode changes", (t) => {
  const { f } = dual(
    t,
    'import {make} from "dual";export const answer:number=make();import type {Public} from "./private.js";export type API=Public;',
  );
  f.write("src/private.ts", 'export type Public="author";');
  f.write("types/package.json", { type: "commonjs" });
  f.write("tsconfig.json", config(["src/main.ts"], { declarationDir: "types" }));
  ok(f.native("--noEmit"));
  verify(f);
});

for (const explicit of [false, true]) {
  test(`a package mode change ${explicit ? "preserves" : "cannot guess"} two native resolution modes`, (t) => {
    const first = explicit ? ' with {"resolution-mode":"import"}' : "";
    const { f } = dual(
      t,
      `import {make} from "dual";export const answer:number=make();import type {Public as ESM} from "mode-shape"${first};import type {Public as CJS} from "mode-shape" with {"resolution-mode":"require"};export type API=${explicit ? "[ESM,CJS]" : "ESM"};const c:CJS="cjs";`,
    );
    f.write("node_modules/mode-shape/package.json", {
      name: "mode-shape",
      version: "1.0.0",
      type: "module",
      exports: { ".": { import: "./esm.d.mts", require: "./cjs.d.cts" } },
    });
    f.write("node_modules/mode-shape/esm.d.mts", 'export type Public="esm";');
    f.write("node_modules/mode-shape/cjs.d.cts", 'export type Public="cjs";');
    f.write("types/package.json", { type: "commonjs" });
    f.write("tsconfig.json", config(["src/main.ts"], { declarationDir: "types" }));
    ok(f.native("--noEmit"));
    if (explicit) {
      verify(f);
    } else {
      assert.throws(() => verify(f), /mode-shape.*ambiguous.*declaration identity/iu);
    }
  });
}

test("a genuine normal public declaration package and ordinary compiler-looking properties stay valid", (t) => {
  const f = diskProject(t);
  f.write("node_modules/tmacro/package.json", {
    name: "tmacro",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./tool.tmacro.d.ts" },
  });
  f.write(
    "node_modules/tmacro/tool.tmacro.d.ts",
    'export interface Public { $mprog$host: number; note: ".tmacro"; }',
  );
  const source =
    'import type {Public} from "tmacro";export const data:Public={ $mprog$host:1,note:".tmacro" };';
  f.write("src/main.ts", source);
  f.write("tsconfig.json", config(["src/main.ts"]));
  ok(f.native("--noEmit"));
  verify(f);
  assert.equal(existsSync(f.path("out")), false);
});

test("native multi-file emitted declarations replace previous artifacts in the check-only consumer", (t) => {
  const f = diskProject(t);
  f.write("src/models.mts", "export interface Model { answer: number; }");
  f.write(
    "src/main.ts",
    'import type {Model} from "./models.mjs";export const item:Model={answer:42};',
  );
  f.write("tsconfig.json", config(["src/main.ts", "src/models.mts"], { declarationDir: "types" }));
  const old = f.write("types/models.d.mts", "export interface Old { unusable: true; }");
  const oldMain = f.write(
    "types/main.d.ts",
    'import type {Nothing} from "./missing.js";export type Stale=Nothing;',
  );
  ok(f.native("--noEmit"));
  const emit = verify(f, [oldMain, old]);
  assert.equal(
    [...emit.outputFiles].filter(([name]) => /\/types\/[^/]+\.d\.[m]?ts$/u.test(name)).length,
    2,
  );
  assert.equal(readFileSync(old, "utf8"), "export interface Old { unusable: true; }");
  assert.equal(
    readFileSync(oldMain, "utf8"),
    'import type {Nothing} from "./missing.js";export type Stale=Nothing;',
  );
  assert.equal(existsSync(f.path("out")), false);
});

test("an apparently ordinary external declaration cannot disguise a transitive compiler meta capability", (t) => {
  const f = diskProject(t);
  f.write("node_modules/public-types/package.json", {
    name: "public-types",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./index.d.ts" },
  });
  f.write("node_modules/public-types/index.d.ts", 'export type {Leaked} from "./internal.js";');
  f.write(
    "node_modules/public-types/internal.d.ts",
    'import type {Quote} from "mprog.ts/meta";export type Leaked=Quote<number>;',
  );
  f.write("src/main.ts", 'import type {Leaked} from "public-types";export type API=Leaked;');
  f.write("tsconfig.json", config(["src/main.ts"]));
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /compile-only|compiler-owned|meta|standalone declaration/iu);
});

test("native triple-slash package dependencies stay ordinary but cannot smuggle compiler meta", (t) => {
  const f = diskProject(t);
  f.write("node_modules/@types/ambient-support/package.json", {
    name: "@types/ambient-support",
    version: "1.0.0",
    types: "index.d.ts",
  });
  f.write(
    "node_modules/@types/ambient-support/index.d.ts",
    "interface PublicAmbient { number: number; }",
  );
  f.write("node_modules/public-types/package.json", {
    name: "public-types",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./index.d.ts" },
  });
  const ordinary = '/// <reference types="ambient-support" />\nexport type Public=PublicAmbient;';
  f.write("node_modules/public-types/index.d.ts", ordinary);
  f.write("src/main.ts", 'import type {Public} from "public-types";export type API=Public;');
  f.write("tsconfig.json", config(["src/main.ts"]));
  ok(f.native("--noEmit"));
  verify(f);
  f.write(
    "node_modules/public-types/index.d.ts",
    `/// <reference types="mprog.ts/meta" />\n${ordinary}`,
  );
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /compile-only|compiler-owned|mprog.ts\/meta/iu);
});

test("author-only paths and previous output cannot supply an otherwise unshipped application declaration", (t) => {
  const f = diskProject(t);
  f.write("src/private.d.ts", "export type Hidden=number;");
  f.write("src/main.ts", 'import type {Hidden} from "@private";export type API=Hidden;');
  f.write(
    "tsconfig.json",
    config(["src/main.ts"], { paths: { "@private": ["./src/private.d.ts"] } }),
  );
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /standalone declaration|TS2307/iu);
  f.write("src/main.ts", 'import type {Hidden} from "./private.js";export type API=Hidden;');
  const yesterday = f.write("out/private.d.ts", "export type Hidden=number;");
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f, [yesterday]), /standalone declaration|TS2307/iu);
  assert.equal(readFileSync(yesterday, "utf8"), "export type Hidden=number;");
});

test("suppression in a reachable ordinary declaration cannot certify an otherwise invalid public type", (t) => {
  const f = diskProject(t);
  f.write("node_modules/public-types/package.json", {
    name: "public-types",
    version: "1.0.0",
    type: "module",
    exports: { ".": "./index.d.ts" },
  });
  f.write("node_modules/public-types/index.d.ts", "// @ts-ignore\nexport type Public=Missing;");
  f.write("src/main.ts", 'import type {Public} from "public-types";export type API=Public;');
  f.write("tsconfig.json", config(["src/main.ts"], { skipLibCheck: true }));
  ok(f.native("--noEmit"));
  assert.throws(() => verify(f), /standalone declaration|Missing|TS2304|suppress/iu);
});
