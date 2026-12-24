import assert from "node:assert/strict";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import { typeFacts } from "../src/capture-evidence.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";

const file = "/app.ts";

const anchor = (d: ts.Node) =>
  JSON.stringify([d.getSourceFile().fileName, d.kind, d.getStart(), d.end]);
const structuralAnchor = (d: ts.Node) =>
  ts.isObjectLiteralExpression(d) || ts.isTypeLiteralNode(d) ? "structural:record" : anchor(d);

function nativeFacts(source: string, owner = anchor) {
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem([[file, source]]),
    createPrograms: [
      {
        rootFiles: [file],
        compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
      },
    ],
  });
  const { program, checker } = firstProject(snapshot);
  const sf = requireSourceFile(program, file);
  assert.deepEqual(
    program.getSemanticDiagnostics().map((d) => d.text),
    [],
  );
  const statement = sf.statements.at(-1);
  assert.ok(statement && ts.isVariableStatement(statement));
  const decl = statement.declarationList.declarations[0];
  return typeFacts(checker.getTypeAtLocation(decl.name), checker, owner);
}

test("shared native alias and target arguments retain their slot without exponential duplication", () => {
  const depth = 12;
  const alias = (value: string) =>
    `type Box<T>=readonly [T]; declare const x:${"Box<".repeat(depth)}${value}${">".repeat(depth)};`;
  const before = nativeFacts(alias("1"));
  assert.ok(before.length < 512, `a finite native argument tree recorded ${before.length} atoms`);
  assert.deepEqual(nativeFacts(alias("1")), before, "independent native checkers agree");
  assert.notDeepEqual(
    nativeFacts(alias("2")),
    before,
    "the actual nested native argument still matters",
  );
});

test("equivalent native evidence retains the same canonical alias slot despite interning", () => {
  const values = "const a={value:1},b={value:2};";
  const second = (type: string) =>
    `type TakeSecond<A,B>=readonly[B];${values}declare let x:${type};`;
  assert.deepEqual(
    nativeFacts(second("TakeSecond<typeof a,typeof a>"), structuralAnchor),
    nativeFacts(second("TakeSecond<typeof a,typeof b>"), structuralAnchor),
  );
  const fixed = (type: string) =>
    `${values}type FixedAnd<T>=readonly[typeof a,T];declare let x:${type};`;
  assert.deepEqual(
    nativeFacts(fixed("FixedAnd<typeof a>"), structuralAnchor),
    nativeFacts(fixed("FixedAnd<typeof b>"), structuralAnchor),
  );
  const nominal = (type: string) =>
    `class A{private tag=1}class B{private tag=1}type Box<T>=readonly[T];declare let x:${type};`;
  assert.notDeepEqual(
    nativeFacts(nominal("Box<A>"), structuralAnchor),
    nativeFacts(nominal("Box<B>"), structuralAnchor),
  );
});

test("projected native alias slots preserve order and repetition", () => {
  const source = (tuple: string) =>
    `class Left{private p=0}class Right{private p=0}type Project<A,B>=readonly[${tuple}];declare let x:Project<Left,Right>;`;
  assert.notDeepEqual(nativeFacts(source("B,A,B")), nativeFacts(source("A,B,B")));
  assert.notDeepEqual(nativeFacts(source("B,A,B")), nativeFacts(source("B,A,A")));
});
