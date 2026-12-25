import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind } from "typescript/sync";
import { CaptureLedger } from "../src/capture.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";
import { captureInlineType, inlineCallableType, verifyTypeOccurrences } from "../src/type-proof.ts";

import type { TypeOrigin } from "../src/type-recipe.ts";

test("only the genuine checked inline argument can supply a caller callable witness", () => {
  const path = resolve(".inline-capture-fixture.ts");
  const text = `declare function run(callback:()=>void):void;
    const xs:number[]=[];
    const named=()=>{xs.push(0)};
    if(false) run(()=>{xs.push(1)});
    if(true) run(function(){xs.push(2)});
    while(false) run(()=>{xs.push(3)});
    run(named);
    run(()=>xs.push(4));
    let actual!:()=>void;
    let wrong!:()=>number;
    declare function refusesCallback(x:string):void;
    // @ts-expect-error The checker can recover a signature even for an invalid argument.
    refusesCallback(()=>1);`;
  using api = new API();
  const open = (content: string) =>
    api.createSnapshot({
      createPrograms: [
        {
          rootFiles: [path],
          compilerOptions: {
            strict: true,
            target: ast.ScriptTarget.ES2022,
            module: ModuleKind.ESNext,
            moduleResolution: ModuleResolutionKind.Bundler,
            types: [],
          },
        },
      ],
      fileSystem: createProjectFileSystem([[path, content]]),
    });
  using snapshot = open(text);
  const ledger = new CaptureLedger();
  const anchor = (n: ast.Node, pos = n.getStart()) => `${n.getSourceFile().fileName}:${pos}`;
  const { program, checker } = firstProject(snapshot);
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  const source = requireSourceFile(program, path);
  const calls: ast.CallExpression[] = [];
  function visit(node: ast.Node) {
    if (
      ast.isCallExpression(node) &&
      ast.isIdentifier(node.expression) &&
      node.expression.text === "run"
    ) {
      calls.push(node);
    }
    node.forEachChild(visit);
  }
  visit(source);
  assert.equal(calls.length, 5);
  const annotations = source.statements
    .filter(ast.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .filter((v) => ast.isIdentifier(v.name) && ["actual", "wrong"].includes(v.name.text))
    .map((v) => v.type);
  const [actual, wrong] = annotations;
  assert.ok(actual && wrong);
  for (const call of calls.slice(0, 3)) {
    assert.ok(inlineCallableType(checker, call, 0));
    const recipe = captureInlineType(call, 0, actual.getText(), open, anchor, ledger, firstProject);
    assert.ok(recipe && "argument" in recipe.origin);
    const check = (
      node: ast.TypeNode,
      origin: TypeOrigin,
      authority = ledger,
      originalPresent = true,
    ) =>
      verifyTypeOccurrences(
        checker,
        source,
        originalPresent ? { start: call.getStart(), end: call.end } : undefined,
        [
          {
            start: node.getStart(),
            end: node.end,
            at: "inline witness",
            origin,
            authored: false,
          },
        ],
        () => "original caller",
        anchor,
        authority,
      );
    assert.doesNotThrow(() => check(actual, recipe.origin));
    assert.doesNotThrow(() => check(actual, recipe.origin, ledger, false));
    assert.equal(
      captureInlineType(call, 0, wrong.getText(), open, anchor, ledger, firstProject),
      undefined,
    );
    // An apparently equivalent checker over different bytes is not the peer
    // which witnessed this exact capture. Keep its mutations outside the
    // call and candidate ranges so offsets alone could otherwise pass.
    assert.equal(
      captureInlineType(
        call,
        0,
        actual.getText(),
        (content) => open(content.replace("run(named);", "run(named) ")),
        anchor,
        ledger,
        firstProject,
      ),
      undefined,
    );
    assert.equal(
      captureInlineType(call, 1, actual.getText(), open, anchor, ledger, firstProject),
      undefined,
    );
    assert.throws(() => check(wrong, recipe.origin), /cannot reify/u);
    assert.throws(() => check(actual, { argument: 1 }), /cannot reify/u);
    assert.throws(() => check(actual, { ...recipe.origin }), /cannot reify/u);
    assert.throws(() => check(actual, recipe.origin, new CaptureLedger()), /cannot reify/u);
  }
  assert.equal(
    inlineCallableType(checker, calls[3], 0),
    undefined,
    "named syntax is not an inline callable",
  );
  const returning = inlineCallableType(checker, calls[4], 0);
  assert.ok(returning);
  assert.equal(returning.id, checker.getTypeAtLocation(calls[4].arguments[0]).id);
  assert.notEqual(returning.id, checker.getContextualType(calls[4].arguments[0])?.id);
  const invalid = source.statements.at(-1);
  assert.ok(
    invalid && ast.isExpressionStatement(invalid) && ast.isCallExpression(invalid.expression),
  );
  assert.ok(
    inlineCallableType(checker, invalid.expression, 0),
    "the syntax remains a real literal",
  );
  assert.equal(
    captureInlineType(invalid.expression, 0, wrong.getText(), open, anchor, ledger, firstProject),
    undefined,
    "an erroneous original application may not mint a native receipt",
  );
});
