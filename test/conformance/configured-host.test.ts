import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { reflect } from "../../src/compiler-reflect.ts";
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

test("configured nested generic host calls use real slots and retain residual local and packed calls", (t) => {
  const f = diskProject(t);
  install(
    f,
    meta + "export function named<T>():Quote<string>{return quote{~{getTypeArg<T>().name}}}",
  );
  f.write(
    "src/outer.tmacro",
    meta +
      `import {named as child} from "fixture-host-macro/first" ${marked};
    export function local<T>():Quote<string>{return quote{~{getTypeArg<T>().name}}}
    export function outer<U>():Quote<string>{
     const a=child<U>();const alias=child<U>;const b=alias();const c=local<U>();
     return quote{~{a}+~{b}+~{c}+child<number>()+local<string>()};
    }`,
  );
  const main = f.write(
    "src/main.ts",
    `import {outer} from "./outer.tmacro" ${marked};export const v=outer<boolean>();`,
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  using session = openConfiguredProject(f.cfg, []);
  const { definitions } = discoverApplication(session);
  using registry = createConfiguredMacroRegistry(session, definitions);
  const key = edge(session, main).key;
  const module = registry.prepare(key);
  const { program, checker } = session.base;
  const file = program.getSourceFile(main);
  assert.ok(file);
  const statement = file.statements.find(ts.isVariableStatement);
  const call = statement?.declarationList.declarations[0].initializer;
  assert.ok(call && ts.isCallExpression(call));
  const slot = checker.getTypeArgumentsForResolvedSignature(checker.getResolvedSignature(call))[0];
  assert.ok(slot);
  assert.ok(module.invokeAnnotated);
  const rendered = module.invokeAnnotated(
    "outer",
    [],
    { U: reflect(checker, slot, call) },
    { file: main, offset: 0, reservedNames: new Set() },
  );
  assert.equal((rendered.text.match(/"boolean"/gu) ?? []).length, 3);
  assert.equal(rendered.callees?.length, 2);
  assert.equal(rendered.callees?.[1].target.file, key);
  assert.equal(rendered.callees?.[0].target.name, "named");
  assert.ok(rendered.callees?.[0].target.file.endsWith("/fixture-host-macro/definition.tmacro"));
  assert.equal(rendered.callees?.[1].target.name, "local");
});

test("authored mapper companion names cannot be used as build types even with a suppression", (t) => {
  const f = diskProject(t);
  f.write("src/child.tmacro", meta + "export function child():Quote<number>{return quote{1}}");
  f.write(
    "src/outer.tmacro",
    meta +
      `import {child as selected} from "./child.tmacro" ${marked};
  // @ts-ignore
  type Forged=selected.$mprog$host;
  export function outer():Quote<number>{return selected();}`,
  );
  const main = f.write(
    "src/main.ts",
    `import {outer} from "./outer.tmacro" ${marked};export const n=outer();`,
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  using session = openConfiguredProject(f.cfg, []);
  const { definitions } = discoverApplication(session);
  assert.throws(() => {
    using registry = createConfiguredMacroRegistry(session, definitions);
    registry.prepare(edge(session, main).key);
  }, /private.*editor|editor.*signature/iu);
});
