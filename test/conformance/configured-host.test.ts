import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { reflect } from "../../src/compiler-reflect.ts";
import { createConfiguredMacroRegistry } from "../../src/configured-host.ts";
import {
  type ConfiguredSession,
  openConfiguredProject,
  resolveMacroImport,
} from "../../src/configured-native.ts";
import { discoverApplication } from "../../src/configured-project.ts";
import { requireSourceFile } from "../../src/native-project.ts";
import {
  config,
  type DiskProject,
  diskProject,
  installTarball,
  ok,
  put,
  rejected,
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
  using session = openConfiguredProject(f.cfg, [], "author-peers");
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
  using session = openConfiguredProject(f.cfg, [], "author-peers");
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
  using session = openConfiguredProject(f.cfg, [], "author-peers");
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
  using session = openConfiguredProject(f.cfg, [], "author-peers");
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
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const { definitions } = discoverApplication(session);
  assert.throws(() => {
    using registry = createConfiguredMacroRegistry(session, definitions);
    registry.prepare(edge(session, main).key);
  }, /private.*editor|editor.*signature/iu);
});

test("a quoted ordinary imported helper carries actual native identity only through surviving copies", (t) => {
  const f = diskProject(t);
  const helper = f.write("src/finish.ts", "export function finish(n:number){return n+1;}");
  f.write("src/impl/finish.ts", "export function finish(n:number){return -n;}");
  const definition = f.write(
    "src/outer.tmacro",
    meta +
      'import {finish} from "./finish.js";export function outer():Quote<number[]>{const fragment=quote{finish(41)};void quote{finish(99)};return quote{[~{fragment},~{fragment}]}}',
  );
  const main = f.write(
    "src/impl/main.ts",
    `import {outer} from "../outer.tmacro" ${marked};export const result=outer();`,
  );
  f.write("tsconfig.json", config(["src/impl/main.ts"]));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const { definitions } = discoverApplication(session);
  using registry = createConfiguredMacroRegistry(session, definitions);
  const module = registry.prepare(edge(session, main).key);
  assert.ok(module.invokeAnnotated);
  const result = module.invokeAnnotated(
    "outer",
    [],
    {},
    { file: main, offset: 0, reservedNames: new Set(["$mprog$runtime1"]) },
  );
  const refs = result.runtimeImports;
  assert.ok(refs);
  assert.equal(refs.length, 2);
  const target = requireSourceFile(session.base.program, helper).fileName;
  const origin = requireSourceFile(session.base.program, definition).fileName;
  assert.deepEqual(
    refs.map((r) => r.ref.target),
    [target, target],
  );
  assert.deepEqual(
    refs.map((r) => r.ref.origin),
    [origin, origin],
  );
  assert.deepEqual(
    refs.map((r) => r.ref.exportName),
    ["finish", "finish"],
  );
  assert.deepEqual(
    refs.map((r) => result.text.slice(r.start, r.end)),
    ["$mprog$runtime2", "$mprog$runtime3"],
  );
  assert.doesNotMatch(result.text, /99/u);
});

test("an undemanded native-checked ordinary build import does not initialize or poison another builder", (t) => {
  const f = diskProject(t);
  const flag = "mprogConfiguredOrdinaryHostNeverRan";
  f.write("src/seed.cts", "export const seed=3;");
  const unused = f.write(
    "src/unused.tmacro",
    meta +
      `import {seed} from "./seed.cjs";Object.defineProperty(globalThis,"${flag}",{value:true,configurable:true});export function unused():Quote<number>{return quote{~{seed}}}`,
  );
  f.write("src/good.tmacro", meta + "export function good():Quote<number>{return quote{42}}");
  const main = f.write(
    "src/main.ts",
    `import {good} from "./good.tmacro" ${marked};export const v=good();`,
  );
  f.write("tsconfig.json", config(["src/main.ts", "src/unused.tmacro"]));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const { definitions } = discoverApplication(session);
  using registry = createConfiguredMacroRegistry(session, definitions);
  const root = session.base.program.getSourceFile(unused);
  assert.ok(root && definitions.has(root.fileName));
  const blocked = registry.prepare(root.fileName);
  const site = { file: main, offset: 0, reservedNames: new Set<string>() };
  assert.equal(
    numberResult(registry.prepare(edge(session, main).key).invoke("good", [], {}, site)),
    42,
  );
  assert.equal(Object.hasOwn(globalThis, flag), false);
  assert.throws(
    () => blocked.invoke("unused", [], {}, site),
    /ordinary.*build.*(import|loader)|loader.*ordinary/iu,
  );
  assert.equal(Object.hasOwn(globalThis, flag), false);

  // The public driver must prepare explicit roots by native identity too.
  ok(f.mprog("build", "-p", f.cfg));
  const url = JSON.stringify(pathToFileURL(f.path("out/main.js")).href);
  assert.equal(
    ok(f.node("--input-type=module", "-e", `import {v} from ${url};console.log(v);`)).trim(),
    "42",
  );
  f.write(
    "src/main.ts",
    `import {unused} from "./unused.tmacro" ${marked};export const v=unused();`,
  );
  rejected(f.mprog("build", "-p", f.cfg), /unused\.tmacro.*ordinary build loader/isu);
});

test("configured transport preserves shorthand key and defers unsupported namespace until a surviving quote", (t) => {
  const f = diskProject(t);
  f.write("src/helper.ts", "export function pick(n:number){return n+1;}");
  f.write(
    "src/outer.tmacro",
    meta +
      'import {pick} from "./helper.js";import * as all from "./helper.js";' +
      "export function good():Quote<number>{void quote{all.pick(100)};const o=quote{({pick})};return quote{~{o}.pick(41)}}" +
      "export function both():Quote<number[]>{const o=quote{({pick})};return quote{[~{o}.pick(1),~{o}.pick(40)]}}" +
      "export function bad():Quote<number>{return quote{all.pick(1)}}",
  );
  const main = f.write(
    "src/main.ts",
    `import {good,both} from "./outer.tmacro" ${marked};const pick=()=>-1, $mprog$runtime1=()=>-2;export const v=[good(),pick(),$mprog$runtime1(),...both()];`,
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const { definitions } = discoverApplication(session);
  using registry = createConfiguredMacroRegistry(session, definitions);
  const module = registry.prepare(edge(session, main).key);
  const site = { file: main, offset: 0, reservedNames: new Set<string>() };
  assert.ok(module.invokeAnnotated);
  const good = module.invokeAnnotated("good", [], {}, site);
  assert.equal(good.runtimeImports?.length, 1);
  assert.match(good.text, /pick:\s*\$mprog\$runtime1/u);
  assert.doesNotMatch(good.text, /100/u);
  const copies = module.invokeAnnotated("both", [], {}, site);
  const live = copies.runtimeImports?.map((r) => copies.text.slice(r.start, r.end));
  assert.ok(live);
  assert.equal(new Set(live).size, 2);
  assert.deepEqual(
    copies.contexts?.flatMap((c) => (c.runtimeValues ? [c.runtimeValues.map((v) => v.name)] : [])),
    live.map((name) => [name]),
  );
  assert.throws(() => module.invoke("bad", [], {}, site), /runtime transport.*named ordinary/u);
  ok(f.mprog("build", "-p", f.cfg));
  const expanded = ok(f.mprog("expand", main, "-p", f.cfg));
  assert.doesNotMatch(expanded, /typeof \$mprog\$runtime|\$mprog\$contextPeer|all\.pick/u);
  assert.match(expanded, /from "\.\/helper\.js"/u);
  const js = readFileSync(f.path("out/main.js"), "utf8");
  assert.doesNotMatch(js, /all\.pick|typeof \$mprog\$runtime/u);
  const url = JSON.stringify(pathToFileURL(f.path("out/main.js")).href);
  assert.equal(
    ok(
      f.node("--input-type=module", "-e", `import {v} from ${url};console.log(v.join(":"))`),
    ).trim(),
    "42:-1:-2:2:41",
  );
});

test("a named import in a __proto__ shorthand remains an own data field in the published application", (t) => {
  const f = diskProject(t);
  f.write("src/helper.ts", "export function pick(n:number){return n+1}");
  f.write(
    "src/record.tmacro",
    `${meta}import {pick as __proto__} from "./helper.js";export function record():Quote<object>{return quote{({__proto__})}}`,
  );
  f.write(
    "src/main.mts",
    `import {record} from "./record.tmacro" ${marked};export const value=record();`,
  );
  f.write("tsconfig.json", config(["src/main.mts"]));
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const uri = JSON.stringify(pathToFileURL(f.path("out/main.mjs")).href);
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `import {value} from ${uri};
      const key=Object.getOwnPropertyDescriptor(value,"__proto__");
      console.log([key?.value(41),key?.enumerable,Object.getPrototypeOf(value)===Object.prototype].join(":"));`,
      ),
    ).trim(),
    "42:true:true",
  );
});

test("configured demanding a build loader blocker rejects the entire actual dependency closure before initialization", (t) => {
  const f = diskProject(t);
  const flag = "mprogConfiguredReadyBeforeBlocker";
  f.write("src/seed.cts", "export const seed=3;");
  f.write(
    "src/ready.tmacro",
    meta +
      `Object.defineProperty(globalThis,"${flag}",{value:true,configurable:true});export function ready():Quote<number>{return quote{1}}`,
  );
  f.write(
    "src/blocked.tmacro",
    meta +
      'import {seed} from "./seed.cjs"; export function blocked():Quote<number>{return quote{~{seed}}}',
  );
  f.write(
    "src/outer.tmacro",
    meta +
      `import {ready} from "./ready.tmacro" ${marked};import {blocked} from "./blocked.tmacro" ${marked};export function outer():Quote<number>{const a=ready();const b=blocked();return quote{~{a}+~{b}}}`,
  );
  const main = f.write(
    "src/main.ts",
    `import {outer} from "./outer.tmacro" ${marked};export const v=outer();`,
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const { definitions } = discoverApplication(session);
  using registry = createConfiguredMacroRegistry(session, definitions);
  const module = registry.prepare(edge(session, main).key);
  assert.throws(
    () => module.invoke("outer", [], {}, { file: main, offset: 0, reservedNames: new Set() }),
    /blocked\.tmacro.*ordinary build loader/isu,
  );
  assert.equal(Object.hasOwn(globalThis, flag), false);
});
