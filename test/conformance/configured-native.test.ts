import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { toRootedFilePath } from "typescript/path";
import { openConfiguredProject, resolveMacroImport } from "../../src/configured-native.ts";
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
  const impl = toRootedFilePath(f.path("node_modules/real-macros/impl.tmacro"), undefined);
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
  for (const edge of [first, second]) {
    assert.equal(edge.key, impl);
    assert.equal(edge.canonical.originalText, authored);
    assert.equal(edge.implementation.canonicalSourceFileName, impl);
    assert.deepEqual(edge.canonical.supplementalSourceFileNames, [edge.implementation.fileName]);
    assert.equal(edge.bindings[0].exportName, "pick");
    assert.equal(edge.bindings[0].caller.getSourceFile().fileName, impl);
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
