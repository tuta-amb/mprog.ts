import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { toRootedFilePath } from "typescript/path";
import { compileProject } from "../../src/compiler.ts";
import { openConfiguredProject, resolveMacroImport } from "../../src/configured-native.ts";
import { discoverApplication, planConfigured } from "../../src/configured-project.ts";
import {
  config,
  diskProject,
  installTarball,
  mapper,
  options,
  put,
} from "../support/configured-project.ts";

const marked = 'with { type: "macro" }';
const authored =
  'import type {Quote} from "mprog.ts/meta"; export function pick(value:number):Quote<number>{return quote {~{value}+1};}';

test("native session: two installed package exports bind one actual mapped implementation in the selected project", (t) => {
  const f = diskProject(t);
  const lib = join(f.work, "package source");
  put(join(lib, "package.json"), {
    name: "real-macros",
    version: "1.0.0",
    type: "module",
    files: ["impl.tmacro"],
    exports: { "./a": "./impl.tmacro", "./b": "./impl.tmacro" },
  });
  put(join(lib, "impl.tmacro"), authored);
  installTarball(f, lib);
  const impl = f.path("node_modules/real-macros/impl.tmacro");
  const text = [
    'import {pick as first} from "real-macros/a" ' + marked + ";",
    'import {pick as second} from "real-macros/b" ' + marked + ";",
    "export const result: number=first(second(40));",
  ].join("\r\n");
  const main = f.write("src/main.ts", text);
  f.write("settings/base.json", {
    compilerOptions: { ...options, rootDir: "../src", outDir: "../app" },
  });
  f.write("tsconfig.json", { extends: "./settings/base.json", files: ["src/main.ts"], ...mapper });
  using host = openConfiguredProject(f.cfg, []);
  const p = host.base;
  const app = p.program.getSourceFile(main);
  assert.ok(app);
  assert.deepEqual(p.program.getSemanticDiagnostics(), []);
  assert.equal(p.parsedCommandLine.options.outDir, toRootedFilePath(f.path("app"), undefined));
  const [first, second] = app.statements
    .filter(ts.isImportDeclaration)
    .map((stmt) => resolveMacroImport(p, stmt));
  assert.ok(first && second);
  assert.equal(realpathSync.native(first.key), realpathSync.native(impl));
  assert.equal(first.key, second.key);
  for (const edge of [first, second]) {
    assert.equal(edge.canonical.originalText, authored);
    assert.equal(edge.implementation.canonicalSourceFileName, edge.key);
    assert.deepEqual(edge.canonical.supplementalSourceFileNames, [edge.implementation.fileName]);
    assert.equal(edge.bindings[0].exportName, "pick");
    assert.equal(edge.bindings[0].caller.getSourceFile().fileName, edge.key);
    assert.equal(edge.bindings[0].builder.getSourceFile().fileName, edge.implementation.fileName);
    assert.equal(edge.bindings[0].caller.type?.getText(), "number");
    assert.equal(edge.bindings[0].builder.type?.getText(), "Quote<number>");
  }
  assert.notEqual(first.bindings[0].localSymbol.id, second.bindings[0].localSymbol.id);
  assert.equal(first.bindings[0].caller.getStart(), second.bindings[0].caller.getStart());
  // A proof overlay is a sibling tree, not a mutation of the authored graph on disk.
  using bad = host.open([[main, text.replace("result: number", "result: string")]]);
  assert.ok(
    host
      .select(bad)
      .program.getSemanticDiagnostics()
      .some((d) => d.code === 2322),
  );
  using clean = host.open([]);
  assert.deepEqual(host.select(clean).program.getSemanticDiagnostics(), []);
  assert.equal(readFileSync(main, "utf8"), text);
  assert.throws(
    () => host.open([[first.implementation.fileName, "export {};"]]),
    /canonical|supplement/u,
  );
});

test("native session: final application projection cuts mapped roots; it never discards ordinary root options or alias targets", (t) => {
  const f = diskProject(t);
  f.write("src/make.tmacro", authored);
  const app = f.write(
    "src/app.ts",
    'import {pick} from "./make.tmacro" ' +
      marked +
      '; import {v} from "@model"; export const result=pick(v);',
  );
  const model = f.write("src/model.ts", "export const v=40;");
  const untouched = f.write("src/other.ts", "export const other = 3;");
  f.write(
    "tsconfig.json",
    config(["src/make.tmacro", "src/app.ts", "src/other.ts"], {
      paths: { "@model": ["./src/model.ts"] },
    }),
  );
  using host = openConfiguredProject(f.cfg, []);
  const before = host.base.program.getSourceFile(app);
  assert.ok(before?.imports.length);
  const expanded = 'import {v} from "@model"; export const result=(v+1);';
  using final = host.open([[app, expanded]], "application");
  const p = host.select(final);
  assert.deepEqual(
    p.program.getRootFileNames(),
    [app, untouched].map((s) => toRootedFilePath(s, undefined)),
  );
  assert.deepEqual(p.program.getSemanticDiagnostics(), []);
  assert.equal(p.program.getSourceFile(f.path("src/make.tmacro")), undefined);
  assert.equal(p.program.getSourceFile(app)?.originalText, expanded);
  const spec = p.program.getSourceFile(app)?.imports[0];
  assert.ok(spec && ts.isStringLiteral(spec));
  assert.equal(
    p.program.getResolvedModuleFromModuleSpecifier(spec)?.resolvedFileName,
    toRootedFilePath(model, undefined),
  );
  assert.equal(host.base.program.getSourceFile(app)?.originalText, before.originalText);
});

test("native application discovery: a build dependency's own marked call is never an application root", (t) => {
  const f = diskProject(t);
  const macro = f.write(
    "src/first.tmacro",
    'import type {Quote} from "mprog.ts/meta"; import type {Stage} from "./build-step.js"; export function one():Quote<number>{const n:Stage=1; return quote {~{n}};}',
  );
  f.write("src/second.tmacro", authored);
  const build = f.write(
    "src/build-step.ts",
    'import {pick} from "./second.tmacro" ' +
      marked +
      "; export const privateAnswer=pick(1); export type Stage=number;",
  );
  const main = f.write(
    "src/main.ts",
    'import {one} from "./first.tmacro" ' + marked + "; export const answer=one();",
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  using host = openConfiguredProject(f.cfg, []);
  assert.deepEqual(host.base.program.getSemanticDiagnostics(), []);
  assert.ok(host.base.program.getSourceFile(build));
  const graph = discoverApplication(host);
  assert.deepEqual([...graph.applications], [toRootedFilePath(main, undefined)]);
  assert.ok(!graph.sources.has(toRootedFilePath(build, undefined)));
  assert.equal(
    graph.definitions.get(toRootedFilePath(macro, undefined)),
    host.base.program.getSourceFile(macro)?.originalText,
  );
});

test("native application discovery: cutting a marked edge cannot drop an ambient provider; explicitly retaining it repairs the same source", (t) => {
  const f = diskProject(t);
  const configFiles = ["src/app.ts"];
  f.write("src/augment.d.ts", "export {}; declare global { interface Selected { other: number } }");
  f.write("src/make.tmacro", 'import type {} from "./augment.js"; ' + authored);
  f.write(
    "src/app.ts",
    'import {pick} from "./make.tmacro" ' +
      marked +
      "; declare global { interface Selected { base: number } } const local=null! as keyof Selected; export const result:unknown=[pick(1),local];",
  );
  f.write("tsconfig.json", config(configFiles));
  {
    using host = openConfiguredProject(f.cfg, []);
    assert.deepEqual(host.base.program.getSemanticDiagnostics(), []);
    assert.throws(() => discoverApplication(host), /augment\.d\.ts.*ambient/u);
  }
  f.write("tsconfig.json", config([...configFiles, "src/augment.d.ts"]));
  {
    using reordered = openConfiguredProject(f.cfg, []);
    assert.throws(() => discoverApplication(reordered), /reorder native ambient/u);
  }
  f.write("tsconfig.json", config(["src/augment.d.ts", ...configFiles]));
  using kept = openConfiguredProject(f.cfg, []);
  assert.doesNotThrow(() => discoverApplication(kept));
});

test("the shared demand loop uses the native package caller, discovery roots and real config for every revision", async (t) => {
  const f = diskProject(t);
  f.write("node_modules/one/plugin.tmacro", authored);
  f.write("node_modules/one/package.json", {
    name: "one",
    version: "1.0.0",
    type: "module",
    exports: { "./make": "./plugin.tmacro" },
  });
  const main = f.write(
    "src/main.ts",
    'import {pick} from "one/make" ' +
      marked +
      '; import type {Expected} from "@types"; export const result: Expected = pick(41);',
  );
  f.write("src/types.ts", "export type Expected=number;");
  f.write("tsconfig.json", config(["src/main.ts"], { paths: { "@types": ["./src/types.ts"] } }));
  const calls: unknown[] = [];
  async function demand() {
    using session = openConfiguredProject(f.cfg, []);
    const graph = discoverApplication(session);
    // This isolates caller proof from the separate host preparation/worker. The
    // fake shim would fail if used: canonical declarations must be native.
    return await compileProject({
      session,
      graph,
      prepareModule: (name) => {
        assert.ok(graph.definitions.has(name));
        assert.equal(
          realpathSync.native(name),
          realpathSync.native(f.path("node_modules/one/plugin.tmacro")),
        );
        return {
          shim: "not TypeScript",
          typeParams: { pick: [] },
          parameters: { pick: [{ name: "value", mode: "data", optional: false, rest: false }] },
          invoke: (_name, args) => {
            calls.push(...args);
            return String(Number(args[0]) + 1);
          },
        };
      },
    });
  }
  const result = await demand();
  const output = result.expanded[toRootedFilePath(main, undefined)];
  assert.doesNotMatch(output, /one\/make|type:\s*"macro"/u);
  assert.match(output, /42/u);
  assert.deepEqual(calls, [41]);
  assert.deepEqual(
    Object.keys(result.js),
    [],
    "configured products require native whole-project emit",
  );
  f.write("src/types.ts", "export type Expected=string;");
  await assert.rejects(demand(), /TS2322/u);
  assert.deepEqual(calls, [41], "invalid authored calls must not enter another builder");
});

test("configured publication plans an evaluated candidate without executing it again; a different authored revision cannot use it", (t) => {
  const f = diskProject(t);
  const main = f.write(
    "src/main.ts",
    'import {pick} from "./make.tmacro" ' + marked + "; export const result = pick(41);",
  );
  f.write("src/make.tmacro", authored);
  f.write("tsconfig.json", config(["src/main.ts"]));
  const r = { config: f.cfg, removedPaths: [], build: true };
  const pending = planConfigured(r);
  assert.ok(pending.kind === "expansion");
  const name = toRootedFilePath(main, undefined);
  const candidate = {
    revision: pending.revision,
    expanded: [[name, "export const result:number = 42;"]] as const,
  };
  const plan = planConfigured(r, candidate);
  assert.ok(plan.kind === "ready");
  assert.match(plan.files.get(toRootedFilePath(f.path("out/main.js"), undefined)) ?? "", /42/u);
  assert.match(
    plan.files.get(toRootedFilePath(f.path("out/main.d.ts"), undefined)) ?? "",
    /result: number/u,
  );
  assert.equal(
    [...plan.files.keys()].some((path) => path.includes(".tmacro")),
    false,
  );
  assert.throws(() => planConfigured(r, { ...candidate, expanded: [] }), /application sources/u);
  f.write("src/make.tmacro", authored.replace("+1", "+2"));
  assert.throws(() => planConfigured(r, candidate), /revision|changed during/u);
});

test("configured admission leaves the assertion-factory annotation to the checked caller loop, never unrelated errors", async (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.ts"]));
  f.write(
    "src/assert.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function make(): Quote<(x:unknown)=>asserts x is string> {return quote {((x:unknown):asserts x is string=>{if(typeof x!=="string")throw Error("bad");})};}',
  );
  const authored =
    'import {make} from "./assert.tmacro" ' +
    marked +
    "; const check=make(); export function run(x:unknown){check(x);return x.toUpperCase();}";
  const main = f.write("src/main.ts", authored);
  let calls = 0;
  async function run() {
    const admission = planConfigured({ config: f.cfg, removedPaths: [], build: false });
    assert.equal(admission.kind, "expansion");
    using session = openConfiguredProject(f.cfg, []);
    assert.ok(session.base.program.getSemanticDiagnostics().some((d) => d.code === 2775));
    const graph = discoverApplication(session);
    return await compileProject({
      session,
      graph,
      prepareModule: () => ({
        shim: "unused",
        typeParams: { make: [] },
        parameters: { make: [] },
        invoke: () => {
          calls++;
          return '((x:unknown):asserts x is string=>{if(typeof x!=="string")throw Error("bad");})';
        },
      }),
    });
  }
  const result = await run();
  assert.match(result.expanded[toRootedFilePath(main, undefined)], /const check:\s*\(/u);
  assert.equal(calls, 1);
  f.write("src/main.ts", authored + "\nconst unrelated: string=3;");
  await assert.rejects(run(), /TS2322/u);
  assert.equal(calls, 1);
});
