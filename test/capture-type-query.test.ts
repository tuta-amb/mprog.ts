import assert from "node:assert/strict";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind } from "typescript/sync";
import { CaptureLedger } from "../src/capture.ts";
import { typeFacts } from "../src/capture-evidence.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";

for (const union of [false, true]) {
  test(`recapturing only the local ${union ? "callable union" : "query"} cannot shed the original selected callable signature`, () => {
    const name = "/source.ts";
    const ledger = new CaptureLedger();
    using api = new API();
    let text = `import type {Packet as A} from "./a";import type {Packet as B} from "./b";
declare const x:A;declare function outer(v:unknown):void;declare function mark(v:unknown):void;
outer(()=>{
${union ? "function read(n:number){void n;return x}function other(s:string){void s;return x}const callable=Math.random()>0?read:other;" : "function read(){return x};"}
mark(()=>{type Selected=typeof ${union ? "callable" : "read"};void(0 as unknown as Selected);})});`;
    const open = (content: string) =>
      api.createSnapshot({
        fileSystem: createProjectFileSystem([
          [name, content],
          ["/a.ts", "export class Packet{private a=1}"],
          ["/b.ts", "export class Packet{private b=1}"],
        ]),
        createPrograms: [
          {
            rootFiles: [name],
            compilerOptions: {
              strict: true,
              module: ModuleKind.ESNext,
              moduleResolution: ModuleResolutionKind.Bundler,
              types: [],
            },
          },
        ],
      });
    function capture(callee: string) {
      using snap = open(text);
      const { program, checker } = firstProject(snap);
      assert.deepEqual(program.getSemanticDiagnostics(), []);
      const source = requireSourceFile(program, name);
      ledger.verify(name, source, checker, open);
      const node = ast.getTokenAtPosition(source, text.lastIndexOf(`${callee}(`)).parent;
      assert.ok(ast.isCallExpression(node));
      return {
        start: node.getStart(),
        end: node.end,
        token: ledger.capture(name, node.arguments[0], checker),
      };
    }
    function verify() {
      using snap = open(text);
      const { program, checker } = firstProject(snap);
      assert.deepEqual(program.getSemanticDiagnostics(), []);
      ledger.verify(name, requireSourceFile(program, name), checker, open);
    }
    const whole = capture("outer");
    const same = `outer(${whole.token.text})`;
    ledger.apply(name, [
      {
        start: whole.start,
        end: whole.end,
        text: same,
        occurrences: [{ capture: whole.token, start: 6, end: 6 + whole.token.text.length }],
      },
    ]);
    text = text.slice(0, whole.start) + same + text.slice(whole.end);
    verify();

    // The callable declarations are now outside the newly captured syntax. Only the
    // earlier genuine queryLocal obligation can require its selected signature.
    const inner = capture("mark");
    const twice = `[mark(${inner.token.text}),mark(${inner.token.text})]`;
    const last = twice.lastIndexOf(inner.token.text);
    ledger.apply(name, [
      {
        start: inner.start,
        end: inner.end,
        text: twice,
        occurrences: [
          { capture: inner.token, start: 6, end: 6 + inner.token.text.length },
          { capture: inner.token, start: last, end: last + inner.token.text.length },
        ],
      },
    ]);
    text = text.slice(0, inner.start) + twice + text.slice(inner.end);
    verify();

    function ordinaryQueryFacts() {
      using snap = open(text);
      const { program, checker } = firstProject(snap);
      const source = requireSourceFile(program, name);
      const observations: ReturnType<typeof typeFacts>[] = [];
      function walk(n: ast.Node) {
        if (ast.isTypeQueryNode(n)) {
          observations.push(
            typeFacts(checker.getTypeFromTypeNode(n), checker, (d) => ledger.declarationId(d)),
          );
        }
        n.forEachChild(walk);
      }
      walk(source);
      return observations;
    }
    const priorFacts = ordinaryQueryFacts();
    // The same local callable declarations and displayed native signatures now
    // refer to a different real returned nominal type. TS diagnostics are still
    // zero. Its previous, twice-copied native signature obligation must reject.
    const at = text.indexOf("x:A") + 2;
    ledger.apply(name, [{ start: at, end: at + 1, text: "B" }]);
    text = text.slice(0, at) + "B" + text.slice(at + 1);
    assert.deepEqual(
      ordinaryQueryFacts(),
      priorFacts,
      "ordinary native display and owner atoms alone cannot see the changed return",
    );
    assert.throws(verify, /Captured native type query changed when moved/u);
  });
}
