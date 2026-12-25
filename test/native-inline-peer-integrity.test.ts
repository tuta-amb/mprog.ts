import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind, SignatureKind } from "typescript/sync";
import { CaptureLedger } from "../src/capture.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";
import { captureInlineType, inlineCallableType } from "../src/type-proof.ts";

test("inline receipt must be minted by exactly the requested checked peer bytes", () => {
  const path = resolve("inline-proof.ts");
  const text =
    "declare function accept(value:()=>unknown):unknown; declare const n:number; accept(()=>n);";
  using api = new API();
  const open = (source: string) =>
    api.createSnapshot({
      fileSystem: createProjectFileSystem([[path, source]]),
      createPrograms: [
        {
          rootFiles: [path],
          compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
        },
      ],
    });
  using before = open(text);
  const p = firstProject(before);
  const file = requireSourceFile(p.program, path);
  assert.deepEqual(p.program.getSemanticDiagnostics(), []);
  const statement = file.statements.at(-1);
  assert.ok(
    statement && ast.isExpressionStatement(statement) && ast.isCallExpression(statement.expression),
  );
  const call = statement.expression;
  const actual = inlineCallableType(p.checker, call, 0);
  assert.ok(actual);
  const [signature] = p.checker.getSignaturesOfType(actual, SignatureKind.Call);
  assert.ok(signature);
  assert.equal(p.checker.getReturnTypeOfSignature(signature).id, p.checker.getNumberType().id);
  const ledger = new CaptureLedger();
  ledger.verify(path, file, p.checker);
  const anchor = (n: ast.Node) => ledger.declarationId(n);
  assert.ok(captureInlineType(call, 0, "()=>number", open, anchor, ledger, firstProject));
  assert.equal(
    captureInlineType(call, 0, "()=>string", open, anchor, ledger, firstProject),
    undefined,
  );
  const fabricated = captureInlineType(
    call,
    0,
    "()=>string",
    (source) => open(source.replace("n:number", "n:string")),
    anchor,
    ledger,
    firstProject,
  );
  assert.equal(
    fabricated,
    undefined,
    "native callback in different peer text cannot supply the original argument’s receipt",
  );
});
