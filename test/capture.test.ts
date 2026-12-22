/** Rebind an actual operand in two independently checked native revisions. */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import { CaptureLedger } from "../src/capture.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";

const name = "/app.ts";
const hole = "/*captured*/";
function relocate(source: string, template: string) {
  const ledger = new CaptureLedger();
  using api = new API();
  const snapshot = (text: string) =>
    api.createSnapshot({
      fileSystem: createProjectFileSystem([[name, text]]),
      createPrograms: [
        {
          rootFiles: [name],
          compilerOptions: {
            strict: true,
            module: ModuleKind.ESNext,
            types: [],
            target: ts.ScriptTarget.ES2022,
          },
        },
      ],
    });
  using before = snapshot(source);
  const original = firstProject(before);
  const file = requireSourceFile(original.program, name);
  assert.deepEqual(
    original.program.getSemanticDiagnostics().map((d) => d.text),
    [],
  );
  ledger.verify("app.ts", file, original.checker);
  const token = ts.getTokenAtPosition(file, source.lastIndexOf("mark("));
  const call = token.parent;
  assert.ok(ts.isCallExpression(call));
  const operand = ledger.capture("app.ts", call.arguments[0], original.checker);
  const occurrences: { start: number; end: number; capture: typeof operand }[] = [];
  let text = "";
  for (const [index, part] of template.split(hole).entries()) {
    if (index) {
      occurrences.push({
        start: text.length,
        end: text.length + operand.text.length,
        capture: operand,
      });
      text += operand.text;
    }
    text += part;
  }
  const start = call.getStart();
  const end = call.end;
  ledger.apply("app.ts", [{ start, end, text, occurrences }]);
  using after = snapshot(source.slice(0, start) + text + source.slice(end));
  const revised = firstProject(after);
  ledger.verify("app.ts", requireSourceFile(revised.program, name), revised.checker);
  assert.deepEqual(
    revised.program.getSemanticDiagnostics().map((d) => d.text),
    [],
  );
}

const prelude = "export {}; declare function mark<T>(x: T): T;\n";

test("copied syntax keeps caller bindings; separate copies may each bind their own parameter", () => {
  relocate(prelude + "const x = 5; mark((a: number) => x + a);", `[(${hole}), (${hole})]`);
  assert.throws(
    () => relocate(prelude + "const x = 5; mark({x});", `((x: number) => (${hole}))(1)`),
    /app\.ts:2:.*binding.*x/i,
  );
});

test("a type query is a value-space capture; an ordinary type reference is type-space", () => {
  relocate(
    prelude + "const X = 5; mark(null as unknown as typeof X);",
    `(() => {type X = number; return (${hole});})()`,
  );
  assert.throws(
    () =>
      relocate(
        prelude + "type X = number; mark(2 as X);",
        `(() => {type X = number; return (${hole});})()`,
      ),
    /binding.*X/i,
  );
});

test("this survives arrows but not a fresh ordinary function with the same receiver type", () => {
  const source = prelude + "function f(this: {x: number}) {return mark(this.x);}";
  relocate(source, `(() => (${hole}))()`);
  assert.throws(
    () => relocate(source, `(function(this: {x:number}) {return (${hole})}).call(this)`),
    /owner.*this/i,
  );
});

test("context-dependent parameter types must not silently widen to any or switch primitive", () => {
  const source =
    "export {}; declare function mark(f: (v:number) => number): unknown;\nmark(v => Number(v));";
  relocate(source, `((${hole}) satisfies ((v:number)=>number))`);
  assert.throws(
    () => relocate(source, `((${hole}) satisfies ((v:string)=>number))`),
    /context.*v/i,
  );
  assert.throws(() => relocate(source, `(${hole})`), /context.*v/i);
});

test("nested calls beginning at the same token keep independent native overload selections", () => {
  relocate(
    prelude +
      'declare function get(): { (x: string): number; (x: number): string }; mark(get()("x"));',
    `(${hole})`,
  );
});

test("a captured call must retain the selected overload, not just its displayed signature", () => {
  const source =
    prelude +
    `
    interface A { tag: "a"; f(x: number): string }
    interface B { tag: "b"; f(x: number): string }
    function work(o: A | B) {if (o.tag === "a") return mark(o.f(1));}
  `;
  assert.throws(
    () => relocate(source, `(() => {o = {tag: "b", f: String}; return (${hole});})()`),
    /native overload/i,
  );
});

test("private names keep their class brand even on an any-typed receiver", () => {
  const source = prelude + "class Outer {#x = 1; work(o: any) {return mark(o.#x)}}";
  assert.throws(
    () => relocate(source, `new class {#x=2; read(){return (${hole})}}().read()`),
    /brand|binding.*#x/i,
  );
});

test("a polymorphic this type cannot acquire a different class owner", () => {
  const source = prelude + "class A {work() {return mark(null as unknown as this)}}";
  relocate(source, `(() => (${hole}))()`);
  assert.throws(
    () => relocate(source, `new class B {read() {return (${hole})}}().read()`),
    /owner.*this/i,
  );
});

test("implicit arguments and new.target survive arrows, but not a new function boundary", () => {
  for (const operand of ["arguments.length", "new.target"]) {
    const source = prelude + `function work() {return mark(${operand})}`;
    relocate(source, `(() => (${hole}))()`);
    assert.throws(
      () => relocate(source, `(function() {return (${hole})})()`),
      /owner.*(arguments|new.target)/i,
    );
  }
});

test("a captured await cannot retarget another async function", () => {
  const source = prelude + "async function work() {return mark(await 3)}";
  relocate(source, `((${hole}) + 1)`);
  assert.throws(() => relocate(source, `(async () => (${hole}))()`), /owner.*await/i);
});

test("a function expression keeps its contextual this type even when its own lexical owner moves intact", () => {
  const source = `export {};
interface A {flag: "a"}; interface B {flag: "b"};
type WithReceiver<T> = (this:T) => string;
declare function mark(f:WithReceiver<A>):void;
mark(function() {return this.flag;});`;
  relocate(source, `((${hole}) satisfies WithReceiver<A>)`);
  assert.throws(
    () => relocate(source, `((${hole}) satisfies WithReceiver<B>)`),
    /(?:owner|context).*this/i,
  );
});

test("a union callable must retain the whole native group, not just its first signature", () => {
  const source =
    prelude +
    `
    type A = (x:number) => 1;
    type B = (x:number) => 2;
    type C = (x:number) => 3;
    declare const a:A, b:B, c:C;
    let f:A|B|C = Math.random() ? a : b;
    mark(f(1));
  `;
  relocate(source, `(() => {f = Math.random() ? a : b; return (${hole})})()`);
  assert.throws(
    () => relocate(source, `(() => {f = Math.random() ? a : c; return (${hole})})()`),
    /native overload/i,
  );
});
