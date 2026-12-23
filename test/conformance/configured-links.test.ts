import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { toRootedFilePath } from "typescript/path";
import { runConfiguredBuild, runConfiguredPlan } from "../../src/build-worker.ts";
import { CaptureLedger } from "../../src/capture.ts";
import { ConfiguredImports } from "../../src/configured-links.ts";
import { openConfiguredProject } from "../../src/configured-native.ts";
import { runtimeReference } from "../../src/configured-runtime.ts";
import { config, diskProject } from "../support/configured-project.ts";

test("generated runtime aliases rebind at exact occurrence, retain a copied value, and vanish if all syntax is discarded with verbatim imports", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/app/main.ts", "src/maker.tmacro"], { verbatimModuleSyntax: true }),
  );
  f.write("src/finish.ts", "export const finish = (x:number)=>x+1;");
  f.write("src/app/finish.ts", "export const finish = (x:number)=>-x;");
  const macro = f.write(
    "src/maker.tmacro",
    'import type {Quote} from "mprog.ts/meta"; import {finish} from "./finish.js"; export function make():Quote<number>{return quote {finish(41)};}',
  );
  const original = "export const n=0;";
  const caller = toRootedFilePath(f.write("src/app/main.ts", original), undefined);
  using h = openConfiguredProject(f.cfg, []);
  const model = h.base.program.getSourceFile(macro);
  assert.ok(model?.supplementalSourceFileNames?.[0]);
  const host = h.base.program.getSourceFile(model.supplementalSourceFileNames[0]);
  const stmt = host?.statements
    .filter(ts.isImportDeclaration)
    .find((s) => ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === "./finish.js");
  const list = stmt?.importClause?.namedBindings;
  assert.ok(list && ts.isNamedImports(list));
  const ref = runtimeReference(h.base, list.elements[0], `${macro}:1`);
  const links = new ConfiguredImports();
  const ledger = new CaptureLedger();
  const app = h.base.program.getSourceFile(caller);
  assert.ok(app);
  ledger.verify(caller, app, h.base.checker);
  const alias = "$mprog$runtime1";
  const rendered = `${alias}(41)`;
  const start = original.indexOf("0");
  const text = links.stage(
    h.base,
    caller,
    rendered,
    start,
    [{ start: 0, end: alias.length, ref }],
    new Set(),
  );
  assert.match(text, /\.\.\/finish\.js/u);
  const put = { start, end: start + 1, text: rendered };
  ledger.apply(caller, [put]);
  const value = original.slice(0, start) + rendered + original.slice(start + 1);
  ledger.apply(caller, [{ start: value.length, end: value.length, text }]);
  const linked = value + text;
  using before = h.open([[caller, linked]]);
  const p = h.select(before);
  links.verify(p, ledger);
  assert.deepEqual(links.prune(p, ledger), new Map());
  assert.deepEqual(
    links.edges.map((e) => e.alias),
    [alias],
  );
  const verified = p.program.getSourceFile(caller);
  assert.ok(verified);
  const root = verified.statements.find(ts.isVariableStatement)?.declarationList.declarations[0]
    .initializer;
  assert.ok(root && ts.isCallExpression(root));
  const capture = ledger.capture(caller, root, p.checker);
  const twice = `${rendered}+${rendered}`;
  const repeat = {
    start,
    end: start + rendered.length,
    text: twice,
    occurrences: [
      { start: 0, end: rendered.length, capture },
      { start: rendered.length + 1, end: twice.length, capture },
    ],
  };
  ledger.apply(caller, [repeat]);
  const duplicate = linked.slice(0, start) + twice + linked.slice(repeat.end);
  using kept = h.open([[caller, duplicate]]);
  const projected = h.select(kept);
  const copied = projected.program.getSourceFile(caller);
  assert.ok(copied);
  ledger.verify(caller, copied, projected.checker);
  assert.deepEqual(links.prune(projected, ledger), new Map());
  const cut = { start, end: start + twice.length, text: "1" };
  ledger.apply(caller, [cut]);
  using removed = h.open([[caller, `${duplicate.slice(0, start)}1${duplicate.slice(cut.end)}`]]);
  const deletions = links.prune(h.select(removed), ledger);
  assert.equal(deletions.get(caller)?.length, 1);
  assert.equal(links.edges.length, 0);
});

test("publication rechecks bare ESM resolution in a fresh process instead of renewing the original resolver cache", async (t) => {
  const f = diskProject(t);
  const importer = f.write("out/main.mjs", "");
  const origin = f.write(
    "src/maker.tmacro",
    'import type {Quote} from "mprog.ts/meta"; export function one():Quote<number>{return quote{1};}',
  );
  f.write(
    "src/app.ts",
    'import {one} from "./maker.tmacro" with {type:"macro"}; export const n=one();',
  );
  f.write("tsconfig.json", config(["src/app.ts"]));
  const selected = f.write("node_modules/final-target/one.mjs", "export const v=1;");
  f.write("node_modules/final-target/two.mjs", "export const v=2;");
  const change = (name: string) =>
    f.write("node_modules/final-target/package.json", {
      name: "final-target",
      type: "module",
      exports: `./${name}.mjs`,
    });
  change("one");
  const proof = {
    at: `${origin}:1`,
    origin,
    importer,
    originalSpecifier: "final-target",
    specifier: "final-target",
    url: pathToFileURL(selected).href,
    local: false,
    conditional: { conditions: [] },
    observations: [],
  };
  // Deliberately no file receipts here: isolate actual loader re-resolution.
  const request = { config: f.cfg, removedPaths: [], build: false };
  const admission = await runConfiguredPlan(request);
  assert.equal(admission.kind, "expansion");
  const checked = await runConfiguredBuild({ ...request, expectedRevision: admission.revision });
  const candidate = { ...checked, runtimeProofs: [proof] };
  const ready = await runConfiguredPlan({ ...request, candidate });
  assert.equal(ready.kind, "ready");
  change("two");
  await assert.rejects(runConfiguredPlan({ ...request, candidate }), /identity changed/u);
});
