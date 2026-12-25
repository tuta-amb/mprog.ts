import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { SignatureKind } from "typescript/sync";
import { config, diskProject, inspect, ok, rejected, tree } from "../support/configured-project.ts";

const ops = `import type { Quote } from "mprog.ts/meta";
export function truthful(fn:Quote<()=>unknown>):Quote<()=>never[]>{return fn as unknown as Quote<()=>never[]>;}
export function narrow(fn:Quote<()=>unknown>):Quote<()=>[]>{return fn as unknown as Quote<()=>[]>;}
export function drop(unused:Quote<()=>unknown>):Quote<number>{return quote{42};}
export function opaque(fn:Quote<()=>unknown>):Quote<unknown>{return fn;}`;
const header = 'import {truthful,narrow,drop,opaque} from "./ops.tmacro" with {type:"macro"};';
const dormant = "export const discarded=drop(()=>new(class{private n=1})());";
test("a captured inferred empty array is not an empty tuple in either configured publication mode; dormant unnameable syntax remains unforced", (t) => {
  for (const emitDeclarationOnly of [false, true]) {
    const f = diskProject(t);
    f.write("src/ops.tmacro", ops);
    const outDir = emitDeclarationOnly ? "types" : "application";
    f.write("tsconfig.json", config(["src/main.mts"], { outDir, emitDeclarationOnly }));
    f.write("src/main.mts", header + dormant + "export const result=truthful(()=>[])();");
    ok(f.native("--noEmit"));
    ok(f.mprog("build", "-p", f.cfg));
    if (!emitDeclarationOnly) {
      const url = pathToFileURL(f.path(outDir + "/main.mjs")).href;
      assert.deepEqual(
        JSON.parse(
          ok(
            f.node(
              "--input-type=module",
              "-e",
              `const {discarded,result}=await import(${JSON.stringify(url)});console.log(JSON.stringify([discarded,result]))`,
            ),
          ),
        ),
        [42, []],
      );
    }
    const declared = readFileSync(f.path(outDir + "/main.d.mts"), "utf8");
    assert.match(declared, /result:/u);
    const consumer = f.write(
      "client/consume.mts",
      [
        `import {result} from "../${outDir}/main.mjs";`,
        "export const n:never[]=result;",
        "// @ts-expect-error A native never[] has number, not zero, as its length.",
        "export const zero:0=result.length;",
      ].join("\n"),
    );
    ok(
      f.node(
        fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json"))),
        "--ignoreConfig",
        "--noEmit",
        "--strict",
        "--module",
        "nodenext",
        consumer,
      ),
    );
    const before = [tree(f.path(outDir)), tree(f.path(".mprog"))];
    const app = f.write(
      "src/main.mts",
      header + "declare const tuple:()=>[]; export const result=narrow(()=>[])();",
    );
    ok(f.native("--noEmit"));
    inspect(f, (p) => {
      const source = p.program.getSourceFile(app);
      assert.ok(source);
      const nodes: ts.Node[] = [];
      function visit(n: ts.Node) {
        nodes.push(n);
        n.forEachChild(visit);
      }
      visit(source);
      const call = nodes
        .filter(ts.isCallExpression)
        .find((n) => ts.isIdentifier(n.expression) && n.expression.text === "narrow");
      const tuple = nodes
        .filter(ts.isVariableDeclaration)
        .find((n) => ts.isIdentifier(n.name) && n.name.text === "tuple");
      assert.ok(call && tuple?.type);
      const actual = p.checker.getTypeAtLocation(call.arguments[0]);
      const wanted = p.checker.getTypeFromTypeNode(tuple.type);
      const value = p.checker.getReturnTypeOfSignature(
        p.checker.getSignaturesOfType(actual, SignatureKind.Call)[0],
      );
      assert.ok(p.checker.isArrayType(value));
      assert.ok(!p.checker.isTupleType(value));
      assert.equal(p.checker.isTypeAssignableTo(actual, wanted), false);
    });
    rejected(
      f.mprog("build", "-p", f.cfg),
      /not assignable|native construction context|inline callable/u,
    );
    assert.deepEqual([tree(f.path(outDir)), tree(f.path(".mprog"))], before);
    f.write("src/main.mts", header + "export const result=opaque(()=>new(class{private n=1})());");
    ok(f.native("--noEmit"));
    rejected(f.mprog("build", "-p", f.cfg), /inline callable|caller.*callable/u);
    assert.deepEqual([tree(f.path(outDir)), tree(f.path(".mprog"))], before);
  }
});

const formals = ["unknown", "any", "()=>unknown[]", "()=>number[]", "()=>void", "()=>never[]", "T"];

test("an erased, generic, or callable formal cannot retarget a captured inline return", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.mts"]));
  const meta = 'import type {Quote} from "mprog.ts/meta";';
  const names = formals.map((_, i) => `narrow${i}`);
  f.write(
    "src/ops.tmacro",
    meta +
      formals
        .map(
          (formal, i) =>
            `export function ${names[i]}${formal === "T" ? "<T>" : ""}(fn:Quote<${formal}>):Quote<()=>[]>{return fn as unknown as Quote<()=>[]>;}`,
        )
        .join("\n"),
  );
  for (const name of names) {
    f.write(
      "src/main.mts",
      `import {${name}} from "./ops.tmacro" with {type:"macro"}; export const result=${name}(()=>[])();`,
    );
    ok(f.native("--noEmit"));
    rejected(
      f.mprog("build", "-p", f.cfg),
      /not assignable|native construction context|inline callable/u,
    );
  }
});
