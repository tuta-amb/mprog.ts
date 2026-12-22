import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const entry =
  'import {make} from "./owners.tmacro" with {type:"macro"}; console.log(JSON.stringify(make()));';
const definition = (type: string, body: string) => `import type {Quote} from "mprog.ts/meta";
export function make():Quote<unknown> {
  let kept:Quote<${type}> | undefined;
  function keep(x:Quote<${type}>) { kept=x; return x; }
  function reuse() { if (!kept) throw Error("missing fragment"); return kept; }
  ${body}
}`;
function where(source: string, marker: string) {
  const position = source.lastIndexOf(marker);
  assert.notEqual(position, -1);
  const lines = source.slice(0, position).split("\n");
  return `owners.tmacro:${lines.length}:${(lines.at(-1)?.length ?? 0) + 1}:`;
}
for (const [what, type, body] of [
  [
    "method receiver",
    "number",
    `class A {n=0; f(){return ~{keep(quote {this.n})}} g(){return ~{reuse()}}}
    const a=new A(), b=new A(); a.n=11; b.n=22; return [a.f(),b.g()];`,
  ],
  [
    "private brand",
    "boolean",
    `let obj:object={};
    class A{#p=1; f(){return ~{keep(quote {#p in obj})}}}
    class B{#p=1; f(){return ~{reuse()}}}
    obj=new A();return [new A().f(),new B().f()];`,
  ],
  [
    "arguments",
    "number",
    `function a(){return ~{keep(quote {arguments.length})}} function b(...xs:number[]){return ~{reuse()}}
    return [a(),b(1,2)];`,
  ],
  [
    "constructor new.target",
    "boolean",
    `const out:boolean[]=[];
    class A{constructor(){out.push(~{keep(quote {Object.is(new.target,A)})})}}
    class B{constructor(){out.push(~{reuse()})}} new A();new B();return out;`,
  ],
  [
    "super receiver",
    "number",
    `class P{val(){return 11}} class Q{val(){return 22}}
    class A extends P{f(){return ~{keep(quote {super.val()})}}}
    class B extends Q{f(){return ~{reuse()}}}return [new A().f(),new B().f()];`,
  ],
  [
    "class static versus instance receiver",
    "number",
    `class A {
    static tag=11; tag=22; static one=~{keep(quote {this.tag})}; two=~{reuse()};
  } return [A.one,new A().two];`,
  ],
] as const) {
  test(`open generated syntax cannot switch its ${what}`, (t) => {
    const source = definition(type, `return quote { (() => { ${body} })() };`);
    const app = buildFixture(t, { "main.ts": entry, "owners.tmacro": source });
    const built = app.build();
    assert.equal(built.status, 1, built.stderr);
    assert.ok(built.stderr.includes(where(source, "~{reuse()}")), built.stderr);
    assert.match(built.stderr, /owner|receiver|private brand/i);
  });
}

test("repeated evaluations of one template own distinct generated receiver instances", (t) => {
  const site = "~{first ? keep(quote {this.n}) : reuse()}";
  const source = definition(
    "number",
    `
    function piece(first:boolean) { return quote {
      new (class { n = ~{first ? 11 : 22}; f(){return ${site}} })().f()
    }; }
    const a=piece(true), b=piece(false);
    return quote { [~{a},~{b}] };`,
  );
  const app = buildFixture(t, { "main.ts": entry, "owners.tmacro": source });
  const built = app.build();
  assert.equal(built.status, 1, built.stderr);
  assert.ok(built.stderr.includes(where(source, site)), built.stderr);
  assert.match(built.stderr, /owner|receiver/i);
});

for (const [what, type, body, expected] of [
  [
    "arrow preserving the method receiver",
    "number",
    `class A{n=11; f(){const a=~{keep(quote {this.n})}; return [a,(()=>~{reuse()})()];}} return new A().f();`,
    [11, 11],
  ],
  [
    "two methods of the same private brand",
    "boolean",
    `let obj:object={};class A{#p=1; f(){return ~{keep(quote {#p in obj})};} g(){return ~{reuse()};}}const a=new A();obj=a;return [a.f(),a.g()];`,
    [true, true],
  ],
] as const) {
  test(`open generated syntax stays valid for ${what}`, (t) => {
    const app = buildFixture(t, {
      "main.ts": entry,
      "owners.tmacro": definition(type, `return quote { (() => { ${body} })() };`),
    });
    const built = app.build();
    assert.equal(built.status, 0, built.stderr);
    const ran = app.app();
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), expected);
  });
}
