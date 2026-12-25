import assert from "node:assert/strict";
import { test } from "node:test";
import * as ts from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import { type CapturedExpression, CaptureLedger } from "../src/capture.ts";
import { arrayFacts, assignmentPattern } from "../src/capture-evidence.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";

const name = "/source.ts";
function fixture(api: API) {
  const ledger = new CaptureLedger();
  function open(text: string) {
    return api.createSnapshot({
      createPrograms: [
        {
          rootFiles: [name],
          compilerOptions: {
            strict: true,
            module: ModuleKind.ESNext,
            allowUnreachableCode: false,
            types: [],
          },
        },
      ],
      fileSystem: createProjectFileSystem([[name, text]]),
    });
  }
  function verify(
    text: string,
    observe?: (
      arg: ts.ArrayLiteralExpression,
      call: ts.CallExpression,
      token: CapturedExpression,
    ) => number,
  ) {
    using snap = open(text);
    const { checker, program } = firstProject(snap);
    assert.deepEqual(
      program.getSemanticDiagnostics().map((d) => d.text),
      [],
    );
    const source = requireSourceFile(program, name);
    ledger.verify(name, source, checker, open);
    if (!observe) {
      return;
    }
    const call = ts.getTokenAtPosition(source, text.lastIndexOf("mark(")).parent;
    assert.ok(ts.isCallExpression(call));
    const arg = call.arguments[0];
    assert.ok(ts.isArrayLiteralExpression(arg));
    const token = ledger.capture(name, arg, checker);
    const slot = observe(arg, call, token);
    ledger.certifyArrays(name, call, new Map([[slot, token]]), checker, open, (n) =>
      api.printer.printNode(n),
    );
  }
  return { ledger, open, verify };
}

test("an intermediate any[] capture cannot erase the first number[] obligation", () => {
  using api = new API();
  const { verify, ledger } = fixture(api);
  let text = "export {};declare const x:number;declare function mark(v:unknown):void;mark([x]);";
  for (const [from, to] of [
    ["number", "any"],
    ["any", "1"],
  ]) {
    let capture: CapturedExpression | undefined;
    verify(text, (_arg, _call, token) => {
      capture = token;
      return 0;
    });
    assert.ok(capture);
    const start = text.indexOf(from);
    const literal = text.indexOf("[x]");
    ledger.apply(name, [
      { start, end: start + from.length, text: to },
      {
        start: literal,
        end: literal + 3,
        text: "[x]",
        occurrences: [{ capture, start: 0, end: 3 }],
      },
    ]);
    text = text.replace(from, to);
  }
  assert.throws(() => verify(text), /Captured array construction changed/u);
});

for (const mode of ["original", "wrong ordinal", "shadow"]) {
  test(`an original binding receipt governs a changed observation (${mode})`, () => {
    using api = new API();
    const { verify, ledger } = fixture(api);
    const prefix = `export {};interface Local {id:number}declare const x:Local;
declare function mark(a:(Local|1)[],b:(Local|1)[]):void;
function run(){`;
    const original = prefix + "mark([x,1],[x,1]);}";
    let capture: CapturedExpression | undefined;
    verify(original, (_n, _call, token) => {
      capture = token;
      return mode === "wrong ordinal" ? 1 : 0;
    });
    assert.ok(capture);
    const body = (mode === "shadow" ? "interface Local{id:number};" : "") + "return [x,1];";
    const start = body.indexOf("[x,1]");
    ledger.apply(name, [
      {
        start: prefix.length,
        end: original.length - 1,
        text: body,
        occurrences: [{ start, end: start + 5, capture }],
      },
    ]);
    const check = () => verify(prefix + body + "}");
    if (mode === "original") {
      check();
    } else {
      assert.throws(check, /Captured array construction changed/u);
    }
  });
}

test("only actual assignment targets are patterns, including nested targets and rest", () => {
  using api = new API();
  const { open } = fixture(api);
  const text = `export {};let a:number[]=[],b=1,rest:number[]=[];
let data:{x:number[][],y:number[][]}={x:[],y:[]};
([a=[1]]=data.x);
({x:[a],y:[a=[2]]}=data);
[...rest]=[3];[[b]]=data.x;
for([b] of data.y){}
({[[4].join()]:[a]}={4:data.x});
`;
  using snap = open(text);
  const f = requireSourceFile(firstProject(snap).program, name);
  const patterns: string[] = [];
  const values: string[] = [];
  function visit(n: ts.Node) {
    if (ts.isArrayLiteralExpression(n)) {
      (assignmentPattern(n) ? patterns : values).push(n.getText());
    }
    n.forEachChild(visit);
  }
  visit(f);
  assert.deepEqual(patterns, [
    "[a=[1]]",
    "[a]",
    "[a=[2]]",
    "[...rest]",
    "[[b]]",
    "[b]",
    "[b]",
    "[a]",
  ]);
  assert.deepEqual(values, ["[]", "[]", "[]", "[]", "[1]", "[2]", "[3]", "[4]"]);
});

test("one batch certifies independent arrays around a dormant inaccessible local", () => {
  using api = new API();
  const { open, ledger } = fixture(api);
  const start =
    "export {};declare function mark(x:(1|2)[],other:unknown):void;function run(){return ";
  const before = start + "mark([1,2],<T,>(v:T)=>[v]);}";
  using snapshot = open(before);
  const { checker, program } = firstProject(snapshot);
  const source = requireSourceFile(program, name);
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  ledger.verify(name, source, checker);
  const call = ts.getTokenAtPosition(source, start.length).parent;
  assert.ok(ts.isCallExpression(call));
  const first = ledger.capture(name, call.arguments[0], checker);
  const second = ledger.capture(name, call.arguments[1], checker);
  let batches = 0;
  const read = (text: string) => {
    batches++;
    return open(text);
  };
  ledger.certifyArrays(
    name,
    call,
    new Map([
      [0, first],
      [1, second],
    ]),
    checker,
    read,
    (n) => api.printer.printNode(n),
  );
  assert.equal(batches, 1);
  const replacement = "[[1,2],[1,2]]";
  ledger.apply(name, [
    {
      start: start.length,
      end: call.end,
      text: replacement,
      occurrences: [1, 7].map((offset) => ({ capture: first, start: offset, end: offset + 5 })),
    },
  ]);
  const after = start + replacement + ";}";
  using next = open(after);
  const revised = firstProject(next);
  assert.deepEqual(revised.program.getSemanticDiagnostics(), []);
  ledger.verify(name, requireSourceFile(revised.program, name), revised.checker, read);
  assert.equal(batches, 2);
});

test("closed anonymous member evidence authenticates actual generic binder owners", () => {
  using api = new API();
  const { open } = fixture(api);
  const text = `export {};
function first<T>(v:T){ [{inner:{v}}]; [{inner:{v}}]; }
function second<T>(v:T){ [{inner:{v}}]; }
class Packet {private id=1};declare const packet:Packet;
[{v:packet}];[{}];[()=>1];`;
  using snap = open(text);
  const { checker, program } = firstProject(snap);
  const file = requireSourceFile(program, name);
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  const arrays: ts.ArrayLiteralExpression[] = [];
  function walk(n: ts.Node) {
    if (ts.isArrayLiteralExpression(n)) {
      arrays.push(n);
    }
    n.forEachChild(walk);
  }
  walk(file);
  // Normalize own copied record declarations; generic declarations are not
  // interchangeable just because their member path/display is the same.
  const facts = arrays.map((n) =>
    arrayFacts(n, checker, (d) =>
      ts.isObjectLiteralExpression(d) ? "copied record" : `${d.kind}/${d.getStart()}`,
    ),
  );
  assert.equal(facts.length, 6);
  assert.equal(facts[0].opaque, undefined);
  assert.deepEqual(facts[0], facts[1]);
  assert.notDeepEqual(facts[0].atoms, facts[2].atoms);
  assert.equal(facts[2].opaque, undefined);
  assert.equal(facts[3].opaque, true);
  assert.equal(facts[4].opaque, undefined);
  assert.equal(facts[5].opaque, true);
});
