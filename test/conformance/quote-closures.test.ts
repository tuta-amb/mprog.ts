import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const main =
  'import {make} from "./m.tmacro" with {type:"macro"}; console.log(JSON.stringify(make()));';
const moduleFor = (
  reference: string,
  store: string,
  suffix = "",
) => `import type {Quote} from "mprog.ts/meta";
export function make():Quote<number[]>{
  let saved:(()=>Quote<number>)|undefined;
  function piece(first:boolean){return quote{new(class{
    n=~{first?11:22};
    f(){const x=this.n;return ~{(()=>{
      if(${store}) saved=()=>quote{~{first?100:200}+${reference}};
      if(!saved)throw Error("missing");return saved();
    })()}${suffix};}
  })().f()};}
  const a=piece(true), b=piece(false);return quote{[~{a},~{b}]};
}`;

for (const [name, ref, message] of [
  ["implicit receiver", "this.n", /owner.*receiver/i],
  ["ordinary lexical binder", "x", /binding 'x'.*scope/i],
] as const) {
  test(`a stored quote factory retains its original ${name} across template evaluations`, (t) => {
    const source = moduleFor(ref, "first");
    const app = buildFixture(t, { "main.ts": main, "m.tmacro": source });
    const built = app.build();
    assert.equal(built.status, 1, built.stderr);
    assert.match(built.stderr, message);
    const line = source.split("\n").findIndex((l) => l.includes("return ~{"));
    assert.match(built.stderr, new RegExp(`m\\.tmacro:${line + 1}:\\d+:`));
  });
}

for (const [name, ref, store, suffix, result] of [
  ["fresh owner in each evaluation", "this.n", "true", "", [111, 222]],
  [
    "a closed stored factory plus freshly constructed receiver",
    "0",
    "first",
    "+~{(()=>quote{this.n})()}",
    [111, 122],
  ],
] as const) {
  test(`native closure capture keeps ${name}`, (t) => {
    const source = moduleFor(ref, store, suffix);
    const app = buildFixture(t, { "main.ts": main, "m.tmacro": source });
    const built = app.build();
    assert.equal(built.status, 0, built.stderr);
    const ran = app.app();
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), result);
  });
}

test("a thunk invoked at a later splice of the same generated method retains its lexical frame", (t) => {
  const escaped = String.raw`\u005f_rt$scope`;
  const source = `import type {Quote} from "mprog.ts/meta";
    export function make():Quote<number>{
      let thunk:(()=>Quote<number>)|undefined;
      function store(f:()=>Quote<number>){thunk=f;return 0;}
      function force(){if(!thunk)throw Error("not ready");return thunk();}
      return quote{new(class{n=41; f(){
        const init=~{store(()=>{const ${escaped}=1;return quote{this.n+~{${escaped}}}})};
        return ~{force()};
      }})().f()};
    }`;
  const app = buildFixture(t, { "main.ts": main, "m.tmacro": source });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(JSON.parse(ran.stdout), 42);
});

const calls =
  'import {make} from "./m.tmacro" with {type:"macro"}; console.log(JSON.stringify([make(true),make(false)]));';

for (const [name, ref, issue] of [
  ["receiver", "this.n", /owner.*receiver/i],
  ["lexical variable", "x", /binding 'x'.*scope/i],
] as const) {
  test(`a stored factory cannot switch its ${name} between two public invocations`, (t) => {
    const source = `import type {Quote} from "mprog.ts/meta";
    let saved:(()=>Quote<number>)|undefined;
    export function make(first:boolean):Quote<number>{return quote{new(class{
      n=~{first?10:20};f(){const x=this.n;return ~{(()=>{
        if(first)saved=()=>quote{~{first?100:200}+${ref}};
        if(!saved)throw Error();return saved();
      })()};}
    })().f()};}`;
    const app = buildFixture(t, { "main.ts": calls, "m.tmacro": source });
    const built = app.build();
    assert.equal(built.status, 1, built.stderr);
    assert.match(built.stderr, issue);
  });
}

test("a stored neutral transformer still accepts fresh explicit syntax across invocations", (t) => {
  const source = `import type {Quote} from "mprog.ts/meta";
  let saved:((q:Quote<number>)=>Quote<number>)|undefined;
  export function make(first:boolean):Quote<number>{return quote{new(class{
    n=~{first?10:20};f(){return ~{(()=>{
      if(first)saved=(q)=>quote{~{q}+1};
      if(!saved)throw Error();return saved(quote{this.n});
    })()};}
  })().f()};}`;
  const app = buildFixture(t, { "main.ts": calls, "m.tmacro": source });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), [11, 21]);
});
