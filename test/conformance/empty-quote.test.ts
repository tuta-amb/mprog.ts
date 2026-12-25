import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, TypeFlags } from "typescript/sync";
import { retainsConstructionIdentity, retainsTypeIdentity } from "../../src/compiler-result.ts";
import { firstProject, requireSourceFile } from "../../src/native-project.ts";
import { createProjectFileSystem } from "../../src/project-filesystem.ts";
import { buildFixture } from "../support/build-fixture.ts";

test("a captured empty array retains its actual inferred element at residual reflection", (t) => {
  const fixture = buildFixture(t, {
    "main.ts": 'import {row} from "./ops.tmacro" with {type:"macro"};console.log(row());',
    "ops.tmacro":
      'import type {Quote} from "mprog.ts/meta";import {inspect} from "./inspect.tmacro" with {type:"macro"};export function row():Quote<string>{const q=quote{[]};return quote{inspect(~{q})};}',
    "inspect.tmacro":
      'import {getTypeArg,type Quote} from "mprog.ts/meta";export function inspect<T>(x:Quote<T>):Quote<string>{const t=getTypeArg<T>();return quote{~{t.kind+":"+t.members[0]?.kind}};}',
  });
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "array:never");
});

test("mapping an empty quote retains the native callback parameter and selected signature", (t) => {
  const fixture = buildFixture(t, {
    "main.ts":
      'import {row} from "./ops.tmacro" with {type:"macro"};const out=row();\n// @ts-expect-error The public result accepts numbers, not arbitrary values.\nif(false)out.push("wrong");\nout.push(42);console.log(out.join(","));',
    "ops.tmacro":
      'import type {Quote} from "mprog.ts/meta";export function row():Quote<number[]>{const q=quote{[]};return quote{~{q}.map(x=>x)};}',
  });
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "42");
});

test("only a construction witness may rebind an intrinsic bottom leaf, not its container or public type", () => {
  const name = join(process.cwd(), "native-empty-proof.ts");
  const source = [
    "declare function id<T>(x:T):T;const result=id([]);",
    "let explicit:never[];let wider:number[];",
    "interface Left<T>{tag?:T}interface Right<T>{tag?:T}let left:Left<never>;let right:Right<never>;",
  ].join("\n");
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem([[name, source]]),
    createPrograms: [
      {
        rootFiles: [name],
        compilerOptions: { strict: true, target: ast.ScriptTarget.ES2022, types: [] },
      },
    ],
  });
  const { checker, program } = firstProject(snapshot);
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  const file = requireSourceFile(program, name);
  const vars = new Map<string, ast.VariableDeclaration>();
  file.forEachChild(function visit(n) {
    if (ast.isVariableDeclaration(n) && ast.isIdentifier(n.name)) {
      vars.set(n.name.text, n);
    }
    n.forEachChild(visit);
  });
  const call = vars.get("result")?.initializer;
  assert.ok(call && ast.isCallExpression(call));
  function bound(key: string) {
    const node = vars.get(key)?.type;
    assert.ok(node);
    return checker.getTypeFromTypeNode(node);
  }
  const inferred = checker.getTypeArgumentsForResolvedSignature(
    checker.getResolvedSignature(call),
  )[0];
  const explicit = bound("explicit");
  assert.ok(inferred.isTypeReference() && explicit.isTypeReference());
  assert.equal(inferred.getTarget().id, explicit.getTarget().id);
  const [implicitLeaf] = checker.getTypeArguments(inferred);
  const [explicitLeaf] = checker.getTypeArguments(explicit);
  assert.equal(implicitLeaf.flags, TypeFlags.Never);
  assert.equal(explicitLeaf.flags, TypeFlags.Never);
  assert.notEqual(implicitLeaf.id, explicitLeaf.id);
  assert.equal(retainsConstructionIdentity(checker, inferred, explicit, call), true);
  assert.equal(retainsTypeIdentity(checker, inferred, explicit, call), false);
  assert.equal(retainsConstructionIdentity(checker, implicitLeaf, explicitLeaf, call), false);
  assert.equal(
    retainsConstructionIdentity(checker, implicitLeaf, explicitLeaf, call, "inference"),
    true,
  );
  assert.equal(
    retainsConstructionIdentity(checker, explicitLeaf, implicitLeaf, call, "inference"),
    false,
  );
  assert.equal(retainsConstructionIdentity(checker, inferred, bound("wider"), call), false);
  const left = bound("left");
  const right = bound("right");
  assert.ok(checker.isTypeAssignableTo(left, right) && checker.isTypeAssignableTo(right, left));
  assert.equal(retainsConstructionIdentity(checker, left, right, call), false);
});
