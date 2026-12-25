import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync, symlinkSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  config,
  type DiskProject,
  diskProject,
  inspect,
  installTarball,
  ok,
  put,
} from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const flag = "__mprogHostEvents";
const record = (event: string) =>
  `const state=globalThis as { ${flag}?:string[] };(state.${flag}??=[]).push(${JSON.stringify(event)});`;
function runHost(
  f: DiskProject,
  main: string,
  name = "outer",
  options: { flags?: readonly string[]; mutate?: string } = {},
) {
  const script = `
    import {openConfiguredProject,resolveMacroImport} from ${JSON.stringify(new URL("../../src/configured-native.ts", import.meta.url).href)};
    import {discoverApplication} from ${JSON.stringify(new URL("../../src/configured-project.ts", import.meta.url).href)};
    import {createConfiguredMacroRegistry} from ${JSON.stringify(new URL("../../src/configured-host.ts", import.meta.url).href)};
    import {verifyHostObservations} from ${JSON.stringify(new URL("../../src/configured-host-loader.ts", import.meta.url).href)};
    import {writeFileSync} from "node:fs";
    import * as ts from "typescript/ast";
    const [cfg,main,name,mutate]=process.argv.slice(1);
    try{
      using session=openConfiguredProject(cfg,[],"author-peers");
      const {definitions}=discoverApplication(session);
      using registry=createConfiguredMacroRegistry(session,definitions);
      const stmt=session.base.program.getSourceFile(main).statements.find(ts.isImportDeclaration);
      const key=resolveMacroImport(session.base,stmt).key;
      const text=registry.prepare(key).invoke(name,[],{},{file:main,offset:0,reservedNames:new Set()});
      const value=new Function("return ("+text+");")();
      if(mutate){
        const evidence=registry.observations();
        writeFileSync(mutate,"{}");
        verifyHostObservations(evidence,session);
      }
      console.log(JSON.stringify({value,events:globalThis.${flag}??[]}));
    }catch(e){
      console.log(JSON.stringify({error:String(e),events:globalThis.${flag}??[]}));
      process.exitCode=1;
    }
  `;
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-import-meta-resolve",
      ...(options.flags ?? []),
      "--input-type=module",
      "-e",
      script,
      f.cfg,
      main,
      name,
      ...(options.mutate ? [options.mutate] : []),
    ],
    {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  return {
    status: result.status,
    ...(JSON.parse(result.stdout) as { value?: unknown; error?: string; events: string[] }),
  };
}
function project(f: DiskProject, body: string) {
  f.write("src/outer.tmacro", meta + body);
  const main = f.write(
    "src/main.ts",
    'import {outer} from "./outer.tmacro" with{type:"macro"};export const result=outer();',
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  return main;
}
function packageFixture(f: DiskProject, source: string, target = "module.mjs") {
  const lib = join(f.work, "ordinary helper package");
  put(join(lib, "package.json"), {
    name: "fixture-ordinary",
    version: "1.0.0",
    type: "module",
    files: ["types.d.ts", target, "wrong.cjs"],
    exports: { ".": { types: "./types.d.ts", import: "./" + target, require: "./wrong.cjs" } },
  });
  put(
    join(lib, "types.d.ts"),
    "export let counter:number;export function bump():void;export function unbound():boolean;",
  );
  put(join(lib, target), source);
  put(join(lib, "wrong.cjs"), "module.exports={counter:-99,bump(){},unbound(){return false}};");
  installTarball(f, lib);
}

test("a local helper uses the physical manifest even when the temp path has an alias", (t) => {
  const f = diskProject(t);
  const helper = f.write("src/helper.ts", "export const value=42;" + record("helper"));
  const observed = f.path("package.json");
  const native = findPackageJSON(pathToFileURL(helper));
  assert.ok(native);
  const physical = realpathSync.native(native);
  if (native !== observed) {
    t.diagnostic(
      JSON.stringify({
        native,
        observed,
        physical,
        observedPhysical: realpathSync.native(observed),
      }),
    );
  }
  assert.equal(physical, realpathSync.native(observed));
  const main = project(
    f,
    'import {value} from "./helper.js";export function outer():Quote<number>{return quote{~{value}}}',
  );
  assert.deepEqual(runHost(f, main), { status: 0, value: 42, events: ["helper"] });
});

test("an ordinary helper reached through a junction cannot borrow a different package scope", (t) => {
  const f = diskProject(t);
  const sibling = join(f.work, "other");
  put(join(sibling, "package.json"), { name: "fixture-consumer", private: true, type: "module" });
  put(join(sibling, "src/helper.ts"), "export const value=42;" + record("helper"));
  const main = project(
    f,
    'import {value} from "./linked/helper.js";' +
      record("outer") +
      "export function outer():Quote<number>{return quote{~{value}}}",
  );
  symlinkSync(join(sibling, "src"), f.path("src/linked"), "junction");
  const result = runHost(f, main);
  assert.equal(result.status, 1);
  assert.match(result.error ?? "", /native package scope changed/u);
  assert.ok(result.error?.includes(f.path("package.json")));
  const selected = findPackageJSON(pathToFileURL(f.path("src/linked/helper.ts")));
  assert.ok(selected);
  assert.equal(realpathSync.native(selected), realpathSync.native(join(sibling, "package.json")));
  assert.ok(result.error?.includes(selected));
  assert.deepEqual(result.events, []);
});

test("ordinary package host uses real ESM import conditions, native live values and namespace identity", (t) => {
  const f = diskProject(t);
  packageFixture(
    f,
    `(globalThis.${flag}??=[]).push("package");export let counter=0;export function bump(){counter++}export function unbound(){return this===undefined}`,
  );
  const main = project(
    f,
    'import {counter,bump,unbound} from "fixture-ordinary";import * as one from "fixture-ordinary";import * as two from "fixture-ordinary";export function outer():Quote<string>{const before=counter;bump();bump();const answer=String(before)+":"+String(counter)+":"+String(one===two)+":"+String(unbound());return quote{~{answer}}}',
  );
  assert.deepEqual(runHost(f, main), { status: 0, value: "0:2:true:true", events: ["package"] });
});

test("ordinary local native ESM cycles keep live bindings and a single instance", (t) => {
  const f = diskProject(t);
  f.write(
    "src/a.ts",
    'import {step} from "./b.js";export let n=0;export function bump(){n++;step()}export function value(){return n}' +
      record("a"),
  );
  f.write(
    "src/b.ts",
    'import {value} from "./a.js";export let m=0;export function step(){m+=value()}' + record("b"),
  );
  const main = project(
    f,
    'import {bump,n} from "./a.js";import {m} from "./b.js";export function outer():Quote<string>{bump();bump();const value=String(n)+":"+String(m);return quote{~{value}}}',
  );
  assert.deepEqual(runHost(f, main), { status: 0, value: "2:3", events: ["b", "a"] });
});

test("cyclic ordinary barrels expose renamed and star exports as live native bindings", (t) => {
  const f = diskProject(t);
  f.write("src/state.ts", `export let n=0;export function bump(){n++}${record("state")}`);
  f.write("src/a.ts", `export {n as current} from "./b.js";export * from "./b.js";${record("a")}`);
  f.write("src/b.ts", `export * from "./a.js";export * from "./state.js";${record("b")}`);
  const main = project(
    f,
    'import {current,bump} from "./a.js";import {n} from "./b.js";export function outer():Quote<string>{const before=current;bump();bump();const value=[before,current,n].join(":");return quote{~{value}}}',
  );
  assert.deepEqual(runHost(f, main), { status: 0, value: "0:2:2", events: ["state", "b", "a"] });
});

test("a literal '*' export and a namespace import are different bindings", (t) => {
  const f = diskProject(t);
  f.write("src/star.ts", `let n=1;export {n as "*"};export function bump(){n++}${record("star")}`);
  const main = project(
    f,
    'import * as ns from "./star.js";import {"*" as value} from "./star.js";export function outer():Quote<string>{const before=value;ns.bump();const answer=[before,value,ns["*"]].join(":");return quote{~{answer}}}',
  );
  assert.deepEqual(runHost(f, main), { status: 0, value: "1:2:2", events: ["star"] });
});

test("ambiguous package stars are absent before any sibling or helper evaluates", (t) => {
  const f = diskProject(t);
  const pkg = "node_modules/barrel/";
  f.write(`${pkg}package.json`, {
    name: "barrel",
    type: "module",
    exports: { types: "./index.d.ts", import: "./index.mjs" },
  });
  f.write(`${pkg}index.d.ts`, 'export declare const value:number;export {value as "*"};');
  f.write(`${pkg}index.mjs`, 'export * from "./left.mjs";export * from "./right.mjs";');
  for (const [name, n] of [
    ["left", 1],
    ["right", 2],
  ] as const) {
    f.write(
      `${pkg}${name}.mjs`,
      `(globalThis.${flag}??=[]).push("${name}");export const value=${n};export {value as "*"};`,
    );
  }
  f.write("src/early.ts", `${record("early")}export {};`);
  for (const name of ["*", "value"]) {
    const main = project(
      f,
      `import "./early.js";import * as ns from "barrel";import {"${name}" as value} from "barrel";${record("outer")}export function outer():Quote<number>{void ns;return quote{~{value}}}`,
    );
    const result = runHost(f, main);
    assert.equal(result.status, 1);
    assert.deepEqual(result.events, []);
    assert.match(result.error ?? "", /named ESM export/u);
    assert.ok(result.error?.includes(JSON.stringify(name)));
  }
});

test("native local ordinary TDZ stays a native loader failure", (t) => {
  const f = diskProject(t);
  f.write("src/a.ts", 'import {b} from "./b.js";export const a:number=b+1;');
  f.write("src/b.ts", 'import {a} from "./a.js";export const b:number=a+1;');
  const main = project(
    f,
    'import {a} from "./a.js";' +
      record("outer") +
      "export function outer():Quote<number>{return quote{~{a}}}",
  );
  const result = runHost(f, main);
  assert.equal(result.status, 1);
  assert.match(result.error ?? "", /before initialization/iu);
  assert.deepEqual(result.events, []);
});

for (const [label, target, body, reason] of [
  [
    "top-level await",
    "module.mjs",
    "await 0;export let counter=1;",
    /top-level await|async module/iu,
  ],
  [
    "module.exports override",
    "module.mjs",
    "const custom={counter:1};export {custom as 'module.exports'};export let counter=1;",
    /module\.exports/iu,
  ],
  ["CommonJS root", "module.cjs", "module.exports={counter:1};", /CommonJS|ESM format/iu],
  [
    "default namespace",
    "module.mjs",
    "export default 42;export let counter=1;",
    /default-export ESM/iu,
  ],
] as const) {
  test(`unsupported ordinary ${label} fails before native or builder effects`, (t) => {
    const f = diskProject(t);
    packageFixture(f, `(globalThis.${flag}??=[]).push("bad module");` + body, target);
    const main = project(
      f,
      'import {counter} from "fixture-ordinary";' +
        record("outer") +
        "export function outer():Quote<number>{return quote{~{counter}}}",
    );
    const result = runHost(f, main);
    assert.equal(result.status, 1);
    assert.match(result.error ?? "", reason);
    assert.deepEqual(result.events, []);
  });
}
test("ordinary side-effect import order follows the authored marked module order", (t) => {
  const f = diskProject(t);
  f.write("src/first.ts", record("first") + "export {};");
  f.write("src/second.ts", record("second") + "export {};");
  f.write(
    "src/child.tmacro",
    meta + record("child") + "export function child():Quote<number>{return quote{1}}",
  );
  const main = project(
    f,
    'import "./first.js";import {child} from "./child.tmacro" with{type:"macro"};import "./second.js";' +
      record("outer") +
      "export function outer():Quote<number>{return child();}",
  );
  assert.deepEqual(runHost(f, main), {
    status: 0,
    value: 1,
    events: ["first", "child", "second", "outer"],
  });
});

test("disabled native synchronous ESM support rejects before an earlier marked module initializes", (t) => {
  const f = diskProject(t);
  f.write(
    "src/child.tmacro",
    meta + record("child") + "export function child():Quote<number>{return quote{1}}",
  );
  f.write("src/helper.ts", record("helper") + "export const n=2;");
  const main = project(
    f,
    'import {child} from "./child.tmacro" with{type:"macro"};import {n} from "./helper.js";export function outer():Quote<number>{return quote{~{child()}+~{n}}}',
  );
  const result = runHost(f, main, "outer", { flags: ["--no-require-module"] });
  assert.equal(result.status, 1);
  assert.deepEqual(result.events, []);
  assert.match(result.error ?? "", /native synchronous ESM loading is disabled/u);
});
test("ordinary executable evidence includes missing nearer manifests", (t) => {
  const f = diskProject(t);
  packageFixture(f, "export let counter=7;", "nested/module.mjs");
  const main = project(
    f,
    'import {counter} from "fixture-ordinary";export function outer():Quote<number>{return quote{~{counter}}}',
  );
  const result = runHost(f, main, "outer", {
    mutate: f.path("node_modules/fixture-ordinary/nested/package.json"),
  });
  assert.equal(result.status, 1);
  assert.match(
    result.error ?? "",
    /package\.json: an ordinary executable build dependency changed/u,
  );
});

test("a single Node module must not stand in for two different native TypeScript sources", (t) => {
  const f = diskProject(t);
  f.write(
    "src/real/counter.ts",
    "export enum Step{One=1}let n=0;export function take(){return n+=Step.One}" + record("counter"),
  );
  f.write("src/first.ts", record("first") + "export {};");
  symlinkSync(f.path("src/real"), f.path("src/alias"), "junction");
  const main = project(
    f,
    'import "./first.js";import {take as real} from "./real/counter.js";import {take as alias} from "./alias/counter.js";' +
      record("outer") +
      'export function outer():Quote<string>{const answer=[real(),alias()].join(":");return quote{~{answer}}}',
  );
  const sources = inspect(f, ({ program }) => {
    const direct = program.getSourceFile(f.path("src/real/counter.ts"));
    const linked = program.getSourceFile(f.path("src/alias/counter.ts"));
    assert.ok(direct && linked);
    assert.notEqual(direct, linked);
    assert.equal(realpathSync.native(direct.fileName), realpathSync.native(linked.fileName));
    return [direct.fileName, linked.fileName];
  });
  const rejected = runHost(f, main);
  assert.equal(rejected.status, 1);
  assert.match(rejected.error ?? "", /distinct native TypeScript sources/u);
  for (const source of sources) {
    assert.ok(rejected.error?.includes(source));
  }
  assert.deepEqual(rejected.events, []);

  // With matching preserve-symlinks semantics these really are two module
  // instances, even though the files have the same bytes and physical path.
  f.write("tsconfig.json", config(["src/main.ts"], { preserveSymlinks: true }));
  assert.deepEqual(runHost(f, main, "outer", { flags: ["--preserve-symlinks"] }), {
    status: 0,
    value: "1:1",
    events: ["first", "counter", "counter", "outer"],
  });
});

test("an aliased local helper must not switch bare packages after a sibling initializes", (t) => {
  const f = diskProject(t);
  f.write("src/real/library/helper.ts", 'import {n} from "nested";export {n};');
  for (const side of ["real", "view"]) {
    const lib = `src/${side}/node_modules/nested`;
    f.write(`${lib}/package.json`, {
      name: "nested",
      type: "module",
      exports: { types: "./index.d.ts", import: "./index.mjs" },
    });
    f.write(`${lib}/index.d.ts`, "export declare const n:number;");
    f.write(
      `${lib}/index.mjs`,
      `(globalThis.${flag}??=[]).push("${side}");export const n=${side === "real" ? 13 : 42};`,
    );
  }
  symlinkSync(f.path("src/real/library"), f.path("src/view/library"), "junction");
  f.write("src/early.ts", record("early") + "export {};");
  const main = project(
    f,
    'import "./early.js";import {n} from "./view/library/helper.js";export function outer():Quote<number>{return quote{~{n}}}',
  );
  const result = runHost(f, main);
  assert.equal(result.status, 1);
  assert.deepEqual(result.events, []);
  assert.match(result.error ?? "", /different physical package scopes/u);

  // Same checker, actual alternate Node identity. Its preserved parent selects
  // the package next to the authored view, not the one next to the real file.
  f.write("tsconfig.json", config(["src/main.ts"], { preserveSymlinks: true }));
  assert.deepEqual(runHost(f, main, "outer", { flags: ["--preserve-symlinks"] }), {
    status: 0,
    value: 42,
    events: ["early", "view"],
  });

  // Conversely, a native path mapping really can select the physical parent's
  // package. The publishing planner must replay that executable lookup, not
  // switch back to the lexical importer's package after a successful expansion.
  f.write(
    "tsconfig.json",
    config(["src/main.ts"], {
      paths: { nested: ["./src/real/node_modules/nested/index.d.ts"] },
    }),
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const url = pathToFileURL(f.path("out/main.js")).href;
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(url)})).result)`,
      ),
    ).trim(),
    "13",
  );
});
