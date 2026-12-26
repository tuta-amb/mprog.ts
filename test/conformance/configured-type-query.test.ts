import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as ast from "typescript/ast";
import { SignatureKind, TypeFormatFlags } from "typescript/sync";
import { config, diskProject, inspect, ok, rejected, tree } from "../support/configured-project.ts";

test("configured saved native query retains the selected owner of a same-display generic record", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/main.mts"], {
      paths: { "@ops": ["./src/ops.tmacro"] },
      sourceMap: true,
      lib: ["es2022", "dom"],
    }),
  );
  f.write("src/a.mts", 'export class Packet{private a=1;kind:"A"="A"}');
  f.write("src/b.mts", 'export class Packet{private b=1;kind:"B"="B"}');
  f.write(
    "src/ops.tmacro",
    `import type {Quote} from "mprog.ts/meta";
    import {getTypeArg} from "mprog.ts/meta";
    let held:Quote<unknown>|undefined;
    export function stash(v:Quote<unknown>):Quote<number>{held=v;return quote{7}}
    export function replay():Quote<unknown>{if(!held)throw Error("empty");return held}
    export function sample<T>():Quote<string>{
      const kind=getTypeArg<T>().fields.find(f=>f.name==="v")?.type.fields.find(f=>f.name==="kind")?.type.value;
      console.error("D_SELECTED_QUERY_SAMPLE:"+kind);
      return quote{~{String(kind)}};
    }`,
  );
  const prelude = [
    'import {Packet as A} from "./a.mjs";import {Packet as B} from "./b.mjs";',
    'import {stash,replay,sample} from "@ops" with {type:"macro"};',
    "function wrap<T>(v:T){return {v}}",
    "type Mixed=ReturnType<typeof wrap<A>>|ReturnType<typeof wrap<B>>;",
    "function choose():Mixed{return wrap(new A())}",
    "const x=choose();",
    "function first(v:Mixed):v is ReturnType<typeof wrap<A>>{return v.v instanceof A}",
  ];
  const stash = "/*🦊*/console.log(stash(()=>{type Selected=typeof x;return sample<Selected>()}));";
  const replay = "console.log((replay() as ()=>string)());";
  const source = (same: boolean) =>
    f.write(
      "src/main.mts",
      [
        ...prelude,
        `if(first(x)){${stash}${same ? replay : ""}}${same ? "" : `else{${replay}}`}`,
        "",
      ].join("\r\n"),
    );
  source(true);
  ok(f.native("--noEmit"));
  const first = f.mprog("build", "-p", f.cfg);
  ok(first);
  assert.match(first.stdout + first.stderr, /D_SELECTED_QUERY_SAMPLE:A/u);
  assert.equal(
    ok(f.node(f.path("out/main.mjs")))
      .trim()
      .replaceAll("\r\n", "\n"),
    "7\nA",
  );
  const previous = [tree(f.path("out")), tree(f.path(".mprog"))];
  source(false);
  ok(f.native("--noEmit"));
  const moved = f.mprog("build", "-p", f.cfg);
  assert.doesNotMatch(moved.stdout + moved.stderr, /D_SELECTED_QUERY_SAMPLE:/u);
  const message = rejected(moved, /Captured native type query changed when moved/u);
  assert.match(message, /main\.mts:8:\d+:/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], previous);
});

test("configured union of local native callable query owners cannot retarget before residual execution", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.mts"], { sourceMap: true }));
  f.write("src/a.mts", 'export class Packet{private a=1;kind:"A"="A"}');
  f.write("src/b.mts", 'export class Packet{private b=1;kind:"B"="B"}');
  f.write(
    "src/ops.tmacro",
    `import type {Quote} from "mprog.ts/meta";
    let held:Quote<unknown>|undefined;
    export function stash(v:Quote<unknown>):Quote<number>{held=v;return quote{7}}
    export function replay():Quote<unknown>{if(!held)throw Error("empty");return held}
    export function trip():Quote<number>{throw Error("D_LOCAL_UNION_QUERY_TRIP")}
    export function guardedReplay():Quote<unknown>{if(!held)throw Error("empty");const current=held;return quote{[~{current},trip()]}}`,
  );
  const prelude = [
    'import {Packet as A} from "./a.mjs";import {Packet as B} from "./b.mjs";',
    'import {stash,replay,guardedReplay} from "./ops.tmacro" with {type:"macro"};',
    "function wrap<T>(v:T){return {v}}",
    "type Mixed=ReturnType<typeof wrap<A>>|ReturnType<typeof wrap<B>>;",
    "function choose():Mixed{return wrap(new A())}",
    "const x=choose(),flag=Math.random()>0;",
    "function first(v:Mixed):v is ReturnType<typeof wrap<A>>{return v.v instanceof A}",
    "let result:unknown[];",
  ];
  const callback = `()=>{const state=x;
    function read(n:number){void n;return state.v}
    function other(s:string){void s;return state.v}
    const callable=flag?read:other;type Selected=typeof callable;
    void(0 as unknown as Selected);
  }`;
  const entry = (left: string, right: string) =>
    f.write(
      "src/main.mts",
      [
        ...prelude,
        `if(first(x)){/*🦊*/const tag=stash(${callback});result=[tag,${left}]}else{result=[0,${right}]}`,
        "export const answer=result;",
      ].join("\r\n"),
    );

  // An independent actual native configured oracle selects the same-displayed
  // union in each branch, with two local callables whose real return owners
  // differ. Neither a name comparison nor a mocked checker certifies this.
  const oracle = entry("null", callback);
  ok(f.native("--noEmit"));
  inspect(f, ({ program, checker }) => {
    const sf = program.getSourceFile(oracle);
    const a = program.getSourceFile(f.path("src/a.mts"));
    const b = program.getSourceFile(f.path("src/b.mts"));
    assert.ok(sf && a && b);
    const types: { display: string; owners: string[] }[] = [];
    function walk(n: ast.Node) {
      if (
        ast.isTypeQueryNode(n) &&
        ast.isIdentifier(n.exprName) &&
        n.exprName.text === "callable"
      ) {
        const type = checker.getTypeFromTypeNode(n);
        assert.ok(type.isUnionType());
        const parts = type.getTypes();
        assert.equal(parts.length, 2);
        const owners = parts.map((part) => {
          const sigs = checker.getSignaturesOfType(part, SignatureKind.Call);
          assert.equal(sigs.length, 1);
          const value = checker.getReturnTypeOfSignature(sigs[0]);
          const declaration = value.getSymbol()?.declarations[0]?.resolve();
          assert.ok(declaration);
          return declaration.getSourceFile().fileName;
        });
        types.push({
          display: checker.typeToString(type, undefined, TypeFormatFlags.NoTruncation),
          owners,
        });
      }
      n.forEachChild(walk);
    }
    walk(sf);
    assert.equal(types.length, 2);
    assert.equal(types[0].display, types[1].display);
    assert.deepEqual(types[0].owners, [a.fileName, a.fileName]);
    assert.deepEqual(types[1].owners, [b.fileName, b.fileName]);
  });

  entry("typeof replay()", "null");
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const url = pathToFileURL(f.path("out/main.mjs")).href;
  assert.deepEqual(
    JSON.parse(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `console.log(JSON.stringify((await import(${JSON.stringify(url)})).answer))`,
        ),
      ),
    ),
    [7, "function"],
  );
  const previous = [tree(f.path("out")), tree(f.path(".mprog"))];
  entry("null", "guardedReplay()");
  ok(f.native("--noEmit"));
  const moved = f.mprog("build", "-p", f.cfg);
  assert.doesNotMatch(moved.stdout + moved.stderr, /D_LOCAL_UNION_QUERY_TRIP/u);
  const message = rejected(moved, /Captured native type query changed when moved/u);
  assert.match(message, /main\.mts:12:\d+:/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], previous);
});
