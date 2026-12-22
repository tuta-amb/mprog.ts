import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const main =
  'import {make} from "./m.tmacro" with {type:"macro"}; console.log(JSON.stringify(make()));';
const helpers = `import type {Quote} from "mprog.ts/meta";
  function plus(v:Quote<number>) {return quote{~{v}+1};}
  function arrow(v:Quote<number>) {return quote{(()=>~{v}+1)()};}
  function local(v:Quote<number>) {return quote{(function(this:{n:number}){return ~{v}+1}).call({n:22})};}
  function via(cb:()=>Quote<number>) {return quote{~{cb()}+1};}`;

test("quote helpers carry open lexical and receiver obligations to their real insertion", (t) => {
  const app = buildFixture(t, {
    "main.ts": main,
    "m.tmacro": `${helpers}
      export function make():Quote<number[]> {return quote{new (class{
        n=11; f(){const x=11;return [
          ~{plus(quote{this.n})},~{arrow(quote{this.n})},~{plus(plus(quote{this.n}))},
          ~{plus(quote{x})},~{local(quote{x})},~{via(()=>quote{this.n})},~{via(()=>quote{x})}
        ]}
      })().f()};}`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), [12, 12, 13, 12, 12, 12, 12]);
});

for (const [what, def, badSite, issue] of [
  [
    "an intervening native receiver",
    `return quote{new(class{n=11;f(){return ~{local(plus(quote{this.n}))}}})().f()};`,
    "~{v}+1}).call",
    /owner.*receiver/i,
  ],
  [
    "a same-spelling sibling declaration",
    `let q:Quote<number>|undefined;
    function keep(v:Quote<number>){q=v;return v} function take(){if(!q)throw Error();return q;}
    return quote{(()=>{ {const x=11; ~{keep(quote{x})};} {const x=22;return ~{plus(plus(take()))}} })()};`,
    "~{plus(plus(take()))}",
    /binding 'x'.*scope/i,
  ],
] as const) {
  test(`transparent composition cannot hide ${what}`, (t) => {
    const source = `${helpers}\nexport function make():Quote<number>{${def}}`;
    const app = buildFixture(t, { "main.ts": main, "m.tmacro": source });
    const built = app.build();
    assert.equal(built.status, 1, built.stderr);
    assert.match(built.stderr, issue);
    // The rejected receiver is a real boundary inside the helper, not the
    // first harmless wrapper. Lexical extrusion is reported by its insertion.
    {
      const line = source.slice(0, source.indexOf(badSite)).split("\n");
      assert.ok(
        built.stderr.includes(`m.tmacro:${line.length}:${(line.at(-1)?.length ?? 0) + 1}:`),
        built.stderr,
      );
    }
  });
}

const brandFixture = (key: string) => `import type {Quote} from "mprog.ts/meta";
  function acrossClass(v:Quote<boolean>){return quote{new(class{
    ${key}=0; read(){return ~{v}}
  })().read()};}
  function acrossArrow(v:Quote<number>){return quote{(()=>~{v})()};}
  export function make():Quote<unknown>{return quote{(()=>{
    let target:object={};
    class Outer{#p=1;read(...args:number[]){
      return [~{acrossClass(quote{#p in target})},~{acrossArrow(quote{arguments.length})}];
    }}
    const instance=new Outer();target=instance;return instance.read(1,2,3);
  })()};}`;

test("only a matching private declaration blocks a brand, and arrows retain arguments", (t) => {
  const app = buildFixture(t, { "main.ts": main, "m.tmacro": brandFixture("#other") });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), [true, 3]);
});

test("a class from a helper cannot shadow an enclosing captured private brand", (t) => {
  const app = buildFixture(t, { "main.ts": main, "m.tmacro": brandFixture("#p") });
  const built = app.build();
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /owner.*private brand '#p'/i);
});
