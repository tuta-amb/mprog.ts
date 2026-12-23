import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { createConfiguredMacroRegistry } from "../../src/configured-host.ts";
import {
  type ConfiguredSession,
  openConfiguredProject,
  resolveMacroImport,
} from "../../src/configured-native.ts";
import { discoverApplication } from "../../src/configured-project.ts";
import {
  config,
  type DiskProject,
  diskProject,
  installTarball,
  put,
} from "../support/configured-project.ts";

const meta = 'import {getTypeArg,type Quote} from "mprog.ts/meta";';
const marked = 'with {type:"macro"}';
function edge(session: ConfiguredSession, main: string) {
  const f = session.base.program.getSourceFile(main);
  const i = f?.statements.find(ts.isImportDeclaration);
  assert.ok(i);
  return resolveMacroImport(session.base, i);
}
function numberResult(text: string) {
  return new Function(`return (${text});`)();
}

test("configured host uses actual ordinary type dependencies and native body before initialization", (t) => {
  const f = diskProject(t);
  const source = f.write(
    "src/one.tmacro",
    meta +
      'import type {Count} from "./model.js"; export function one():Quote<number>{const n:Count=1;return quote{~{n}}}',
  );
  f.write("src/model.ts", "export type Count=number;");
  const main = f.write(
    "src/main.ts",
    `import {one} from "./one.tmacro" ${marked};export const v=one();`,
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  using session = openConfiguredProject(f.cfg, []);
  const { definitions } = discoverApplication(session);
  using registry = createConfiguredMacroRegistry(session, definitions);
  const key = edge(session, main).key;
  assert.equal(
    numberResult(
      registry
        .prepare(key)
        .invoke("one", [], {}, { file: main, offset: 0, reservedNames: new Set() }),
    ),
    1,
  );
  assert.equal(
    readFileSync(source, "utf8"),
    meta +
      'import type {Count} from "./model.js"; export function one():Quote<number>{const n:Count=1;return quote{~{n}}}',
  );
});

function install(f: DiskProject, source: string) {
  const library = join(f.work, "macro package");
  put(join(library, "package.json"), {
    name: "fixture-host-macro",
    version: "1.0.0",
    type: "module",
    files: ["definition.tmacro"],
    exports: { "./first": "./definition.tmacro", "./same": "./definition.tmacro" },
  });
  put(join(library, "definition.tmacro"), source);
  installTarball(f, library);
}
test("two packed subpaths share one actual checked module and true host signature", (t) => {
  const f = diskProject(t);
  install(
    f,
    meta + "let n=0; export function next():Quote<number>{const v=++n;return quote{~{v}}}",
  );
  f.write(
    "src/outer.tmacro",
    meta +
      `import {next as first} from "fixture-host-macro/first" ${marked};import {next as same} from "fixture-host-macro/same" ${marked};export function outer():Quote<number[]>{const a=first(),b=same();return quote{[~{a},~{b}]}}`,
  );
  const main = f.write(
    "src/main.ts",
    `import {outer} from "./outer.tmacro" ${marked};export const v=outer();`,
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  using session = openConfiguredProject(f.cfg, []);
  const { definitions } = discoverApplication(session);
  using registry = createConfiguredMacroRegistry(session, definitions);
  const key = edge(session, main).key;
  const m = registry.prepare(key);
  const site = { file: main, offset: 0, reservedNames: new Set<string>() };
  assert.deepEqual(numberResult(m.invoke("outer", [], {}, site)), [1, 2]);
  assert.deepEqual(numberResult(m.invoke("outer", [], {}, site)), [3, 4]);
});

test("configured host preflights actual bad mapped body without any initialization", (t) => {
  const f = diskProject(t);
  const flag = "mprogConfiguredNeverRun";
  f.write(
    "src/one.tmacro",
    meta +
      `Object.defineProperty(globalThis,"${flag}",{value:true,configurable:true});export function one():Quote<number>{const n:number="bad";return quote{~{n}}}`,
  );
  const main = f.write(
    "src/main.ts",
    `import {one} from "./one.tmacro" ${marked};export const v=one();`,
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  using session = openConfiguredProject(f.cfg, []);
  const key = edge(session, main).key;
  const definitions = new Map([[key, readFileSync(key, "utf8")]]);
  assert.throws(() => {
    using registry = createConfiguredMacroRegistry(session, definitions);
    registry.prepare(key);
  }, /2322/u);
  assert.equal(Object.hasOwn(globalThis, flag), false);
});
