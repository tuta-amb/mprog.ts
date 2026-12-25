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

test("a read-only type peer keeps external declaration identity and its own local binders", () => {
  const ledger = new CaptureLedger();
  const signature = "<T>(x:T, y:Model)=>T";
  const text = `export {}; type Model = {n:number}; let original!: ${signature};`;
  using api = new API();
  function snapshot(source: string) {
    return api.createSnapshot({
      fileSystem: createProjectFileSystem([[name, source]]),
      createPrograms: [
        {
          rootFiles: [name],
          compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
        },
      ],
    });
  }
  using before = snapshot(text);
  const original = firstProject(before);
  const source = requireSourceFile(original.program, name);
  ledger.verify("app.ts", source, original.checker);
  let syntax: ts.Node | undefined = ts.getTokenAtPosition(source, text.indexOf(signature));
  while (syntax && !ts.isFunctionTypeNode(syntax)) {
    syntax = syntax.parent;
  }
  assert.ok(syntax);
  const capture = ledger.capture("app.ts", syntax, original.checker);

  const valid = `\nlet valid!: ${signature};`;
  const invalid = `\nfunction nested(){type Model = {n:number}; let invalid!: ${signature};}`;
  using after = snapshot(text + valid + invalid);
  const peer = firstProject(after);
  assert.deepEqual(peer.program.getSemanticDiagnostics(), []);
  const rebound = requireSourceFile(peer.program, name);
  const anchor = (n: ts.Node) =>
    n.getSourceFile().fileName !== name || n.getStart() < text.length
      ? ledger.declarationId(n)
      : undefined;
  function use(at: number) {
    return { capture, start: at, end: at + capture.text.length };
  }
  const good = use((text + valid).lastIndexOf(signature));
  const bad = use((text + valid + invalid).lastIndexOf(signature));
  assert.equal(ledger.verifyPeer(good, rebound, peer.checker, anchor), true);
  assert.equal(ledger.verifyPeer(bad, rebound, peer.checker, anchor), false);
  assert.equal(
    ledger.verifyPeer({ ...good, start: good.start - 1 }, rebound, peer.checker, anchor),
    false,
  );
  assert.equal(
    ledger.verifyPeer({ ...good, capture: { text: capture.text } }, rebound, peer.checker, anchor),
    false,
  );
  // A successful and a failed hypothetical insertion don't alter real ledger
  // provenance or register any additional proof sites.
  ledger.verify("app.ts", source, original.checker);
});

test("a certified proof-only peer records native bindings, including implicit array owners", () => {
  const ledger = new CaptureLedger();
  const signature = "[Model, Model[]]";
  const original = "export {}; type Model = {n:number};";
  const declaration = `\nlet peer!: ${signature};`;
  const at = original.length + declaration.indexOf(signature);
  using api = new API();
  function snapshot(text: string) {
    return api.createSnapshot({
      fileSystem: createProjectFileSystem([[name, text]]),
      createPrograms: [
        {
          rootFiles: [name],
          compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
        },
      ],
    });
  }
  using initial = snapshot(original);
  const start = firstProject(initial);
  const base = requireSourceFile(start.program, name);
  ledger.verify("app.ts", base, start.checker);
  const external = (n: ts.Node) =>
    n.getSourceFile().fileName !== name || n.getStart() < original.length
      ? ledger.declarationId(n)
      : undefined;
  using proof = snapshot(original + declaration);
  const native = firstProject(proof);
  assert.deepEqual(native.program.getSemanticDiagnostics(), []);
  const file = requireSourceFile(native.program, name);
  let syntax: ts.Node | undefined = ts.getTokenAtPosition(file, at);
  while (syntax && !ts.isTupleTypeNode(syntax)) {
    syntax = syntax.parent;
  }
  assert.ok(syntax);
  const capture = ledger.capturePeer(syntax, native.checker, external);
  assert.ok(capture);
  const use = { capture, start: at, end: at + capture.text.length };
  assert.equal(ledger.verifyPeer(use, file, native.checker, external), true);
  // Even if an imagined peer was valid, it cannot become real generated
  // syntax or claim provenance by being passed as a renderer capture.
  assert.throws(
    () =>
      ledger.apply("app.ts", [
        {
          start: original.length,
          end: original.length,
          text: capture.text,
          occurrences: [{ ...use, start: 0, end: capture.text.length }],
        },
      ]),
    /Invalid captured occurrence/u,
  );
  using changed = snapshot(
    original + declaration + "\ndeclare global { interface Array<T> { readonly marker: true } }",
  );
  const modified = firstProject(changed);
  assert.deepEqual(modified.program.getSemanticDiagnostics(), []);
  assert.equal(
    ledger.verifyPeer(use, requireSourceFile(modified.program, name), modified.checker, external),
    false,
    "an implicit array's native supplying declaration is part of the proof",
  );
});

test("only wholly retained live quote contexts are attached relative to an authentic capture", () => {
  const text = "export {}; const a = (([] as number[])); const b = 1;";
  const ledger = new CaptureLedger();
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem([[name, text]]),
    createPrograms: [
      {
        rootFiles: [name],
        compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
      },
    ],
  });
  const { program, checker } = firstProject(snapshot);
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  const file = requireSourceFile(program, name);
  ledger.verify("app.ts", file, checker);
  const declaration = (s: string) => {
    const n = ts.getTokenAtPosition(file, text.indexOf(s));
    assert.ok(ts.isVariableDeclaration(n.parent));
    assert.ok(n.parent.initializer);
    return n.parent.initializer;
  };
  const a = declaration("a =");
  const b = declaration("b =");
  const raw = text.indexOf("[]");
  const old = {
    start: raw,
    end: raw + 2,
    raw: { start: raw, end: raw + 2 },
    whole: { start: a.getStart(), end: a.end },
    mode: "inferred" as const,
    meta: { at: "earlier", slots: [], observations: [] },
    observed: [],
    slots: [],
    I: { start: text.indexOf("number[]"), end: text.indexOf("number[]") + 8, bindings: [] },
  };
  const unrelated = {
    ...old,
    start: b.getStart(),
    end: b.end,
    raw: { start: b.getStart(), end: b.end },
    whole: { start: b.getStart(), end: b.end },
    I: undefined,
  };
  const token = ledger.capture("app.ts", a, checker, false, [old, unrelated]);
  assert.equal(token.retainedContexts?.length, 1);
  const [retained] = token.retainedContexts ?? [];
  assert.equal(token.text.slice(retained.raw.start, retained.raw.end), "[]");
  assert.equal(token.text.slice(retained.I?.start, retained.I?.end), "number[]");
  const inner = ts.getTokenAtPosition(file, raw).parent;
  assert.ok(ts.isArrayLiteralExpression(inner));
  assert.equal(
    ledger.capture("app.ts", inner, checker, false, [old]).retainedContexts,
    undefined,
    "copying a subexpression does not invent ownership of its enclosing quote",
  );
});

test("only a real native inline function argument can receive a caller callable witness", () => {
  const text = prelude + "const fn=()=>{}; const obj={fn}; mark((()=>{})); mark(fn); mark(obj.fn);";
  const ledger = new CaptureLedger();
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem([[name, text]]),
    createPrograms: [
      {
        rootFiles: [name],
        compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
      },
    ],
  });
  const { program, checker } = firstProject(snapshot);
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  const file = requireSourceFile(program, name);
  ledger.verify("app.ts", file, checker);
  function argument(spelling: string) {
    const n = ts.getTokenAtPosition(file, text.lastIndexOf(spelling)).parent;
    assert.ok(ts.isCallExpression(n));
    return n.arguments[0];
  }
  const recipe = { text: "()=>void", origin: { slot: 0, path: [] } };
  const inline = { at: "app.ts:2:1", recipe };
  const literal = ledger.capture("app.ts", argument("mark((()=>{}))"), checker, false, [], inline);
  assert.deepEqual(literal.inlineCallable, inline);
  assert.ok(Object.isFrozen(literal.inlineCallable));
  assert.equal(literal.text, "(()=>{})");
  for (const call of ["mark(fn)", "mark(obj.fn)"]) {
    const arg = argument(call);
    assert.throws(
      () => ledger.capture("app.ts", arg, checker, false, [], inline),
      /actual function literal/u,
    );
    assert.equal(ledger.capture("app.ts", arg, checker).inlineCallable, undefined);
  }
});

test("original capture authority distinguishes identical bytes, forged tokens and later copies", () => {
  const text = prelude + "const fn=()=>42; mark(fn); mark(fn);";
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem([[name, text]]),
    createPrograms: [
      {
        rootFiles: [name],
        compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
      },
    ],
  });
  const { program, checker } = firstProject(snapshot);
  const file = requireSourceFile(program, name);
  const ledger = new CaptureLedger();
  ledger.verify("app.ts", file, checker);
  const offset = text.lastIndexOf("fn");
  const token = ledger.capture("app.ts", ts.getTokenAtPosition(file, offset), checker);
  const matches = (at: number, capture = token) =>
    ledger.matchesOriginal(capture, "app.ts", at, at + 2);
  assert.ok(matches(offset));
  assert.equal(matches(offset, { ...token }), false);
  assert.equal(matches(text.indexOf("mark(fn)") + 5), false);
  ledger.apply("app.ts", [
    {
      start: offset,
      end: offset + 2,
      text: "fn",
      occurrences: [{ start: 0, end: 2, capture: token }],
    },
  ]);
  assert.equal(ledger.origin("app.ts", offset).offset, offset);
  assert.equal(matches(offset), false);
});

test("a callable peer receipt distinguishes changed returns and same-shaped signature owners", () => {
  const text =
    prelude +
    "const left=()=>42; const peer=()=>42; const fn=left; mark(fn); const generic=<T>(v:T)=>v; mark(generic);";
  using api = new API();
  const snap = (source: string) =>
    api.createSnapshot({
      fileSystem: createProjectFileSystem([[name, source]]),
      createPrograms: [
        {
          rootFiles: [name],
          compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
        },
      ],
    });
  using before = snap(text);
  const original = firstProject(before);
  const base = requireSourceFile(original.program, name);
  const ledger = new CaptureLedger();
  ledger.verify("app.ts", base, original.checker);
  const offset = text.indexOf("mark(fn)") + 5;
  const operand = ts.getTokenAtPosition(base, offset);
  const anchor = (node: ts.Node) => ledger.declarationId(node);
  const receipt = ledger.capturePeer(operand, original.checker, anchor, true);
  const plain = ledger.capturePeer(operand, original.checker, anchor);
  assert.ok(receipt && plain);
  assert.equal(ledger.matchesOriginal(receipt, "app.ts", offset, offset + 2), false);
  const use = { capture: receipt, start: offset, end: offset + 2 };
  assert.equal(ledger.verifyPeer(use, base, original.checker, anchor), true);
  for (const source of [text.replace("()=>42", "()=>''"), text.replace("fn=left", "fn=peer")]) {
    using changed = snap(source);
    const native = firstProject(changed);
    assert.deepEqual(native.program.getSemanticDiagnostics(), []);
    const file = requireSourceFile(native.program, name);
    assert.equal(
      ledger.verifyPeer({ ...use, capture: plain }, file, native.checker, anchor),
      true,
      "the variable binding is still the same, so only the genuine callable proof distinguishes it",
    );
    assert.equal(ledger.verifyPeer(use, file, native.checker, anchor), false);
  }
  const generic = ts.getTokenAtPosition(base, text.indexOf("mark(generic)") + 5);
  assert.equal(ledger.capturePeer(generic, original.checker, anchor, true), undefined);
});

test("an inferred array literal retains its actual global Array owner, not a local spelling", () => {
  const sourceText = "export {}; const numbers:number[]=[1];";
  const extra = "/array-owner.d.ts";
  using api = new API();
  const ledger = new CaptureLedger();
  const open = (ambient: string) =>
    api.createSnapshot({
      fileSystem: createProjectFileSystem([
        [name, sourceText],
        [extra, ambient],
      ]),
      createPrograms: [
        {
          rootFiles: [name, extra],
          compilerOptions: { strict: true, module: ModuleKind.ESNext, types: [] },
        },
      ],
    });
  using before = open("export {};");
  const original = firstProject(before);
  const source = requireSourceFile(original.program, name);
  ledger.verify("app.ts", source, original.checker);
  const from = sourceText.indexOf("[1]");
  const node = ts.getTokenAtPosition(source, from).parent;
  assert.ok(ts.isArrayLiteralExpression(node));
  const capture = ledger.capture("app.ts", node, original.checker);
  const occurrence = { capture, start: from, end: from + 3 };
  const anchor = (n: ts.Node) => ledger.declarationId(n);
  for (const [ambient, valid] of [
    ["export {}; interface Array<T>{local:T}", true],
    ["export {}; declare global { interface Array<T>{readonly marker:true} }", false],
  ] as const) {
    using after = open(ambient);
    const project = firstProject(after);
    assert.deepEqual(project.program.getSemanticDiagnostics(), []);
    assert.equal(
      ledger.verifyPeer(
        occurrence,
        requireSourceFile(project.program, name),
        project.checker,
        anchor,
      ),
      valid,
    );
  }
});

test("primitive property captures offer their native base only in the donor direction", () => {
  const declarations = `export {};
    declare function broad(v:{xs:number}):void;declare function exact(v:{xs:1}):void;`;
  relocate(
    declarations + "declare function mark(x:{xs:1}):void;mark({xs:1});",
    `[broad(${hole}),exact(${hole})]`,
  );
  assert.throws(
    () =>
      relocate(
        declarations + "declare function mark(x:{xs:number}):void;mark({xs:1});",
        `[broad(${hole}),exact(${hole})]`,
      ),
    /Captured .*property.*changed when moved/iu,
    "a second copy cannot prove narrowing with its own wider alternative",
  );
});
