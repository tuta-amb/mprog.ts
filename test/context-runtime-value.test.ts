import assert from "node:assert/strict";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { runtimeReference } from "../src/configured-runtime.ts";
import {
  authorRuntimeQuery,
  callerRuntimeQuery,
  runtimeField,
} from "../src/context-runtime-value.ts";
import { config, diskProject, inspect } from "./support/configured-project.ts";

test("a carried field's private type query cannot borrow a second alias, another native owner, or an ambiguous property", (t) => {
  const f = diskProject(t);
  for (const file of ["src/a.mts", "src/b.mts"]) {
    f.write(file, "export function pick(x:number){return x+1;}");
  }
  const app = f.write(
    "src/app.mts",
    String.raw`import {pick as p, pick as sibling} from "./a.mjs";import {pick as other} from "./b.mjs";
const record={re\u0061d:p}, overwritten={...record, read:p}, lowered={["__proto__"]:p}, setter={__proto__:p}, computed={["read"]:p};
type First={read:typeof p}; type Other={read:typeof other}; type Sibling={read:typeof sibling};`,
  );
  f.write("tsconfig.json", config(["src/app.mts"]));
  inspect(f, (p) => {
    const file = p.program.getSourceFile(app);
    assert.ok(file);
    assert.deepEqual(p.program.getSemanticDiagnostics(), []);
    const items = file.statements.filter(ast.isImportDeclaration).flatMap((s) => {
      const n = s.importClause?.namedBindings;
      return n && ast.isNamedImports(n) ? Array.from(n.elements) : [];
    });
    const raw = file.statements.find(ast.isVariableStatement);
    assert.ok(raw);
    const [record, overwritten, lowered, setter, computed] = raw.declarationList.declarations.map(
      (d) => d.initializer,
    );
    assert.ok(record && overwritten && lowered && setter && computed);
    assert.equal(runtimeField(lowered, "__proto__"), undefined);
    assert.equal(runtimeField(lowered, "__proto__", "rendered")?.text, "p");
    assert.equal(runtimeField(setter, "__proto__"), undefined);
    assert.equal(runtimeField(setter, "__proto__", "rendered"), undefined);
    assert.equal(runtimeField(computed, "read", "rendered"), undefined);
    assert.equal(runtimeField(record, "read")?.text, "p");
    assert.equal(runtimeField(overwritten, "read"), undefined);
    const owners = items.map((i) => ({ property: "read", ref: runtimeReference(p, i, "test") }));
    const [right, , wrong] = owners;
    assert.ok(right && wrong);
    const types = file.statements.filter(ast.isTypeAliasDeclaration).map((a) => a.type);
    for (const [index, type] of types.entries()) {
      assert.ok(ast.isTypeLiteralNode(type));
      const field = type.members[0];
      assert.ok(
        ast.isPropertySignatureDeclaration(field) &&
          field.type &&
          ast.isTypeQueryNode(field.type) &&
          ast.isIdentifier(field.type.exprName),
      );
      const n = field.type.exprName;
      assert.equal(authorRuntimeQuery(p.checker, record, type, n, []), undefined);
      assert.equal(
        authorRuntimeQuery(p.checker, record, type, n, [right]),
        index === 0 ? right : undefined,
      );
      assert.equal(callerRuntimeQuery(p, record, n, right), index === 0);
      assert.equal(callerRuntimeQuery(p, record, n, wrong), false);
    }
  });
});
