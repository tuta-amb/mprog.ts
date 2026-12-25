import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const macros = `import type {Quote} from "mprog.ts/meta";
 export function retarget(fn:Quote<()=>unknown>):Quote<()=>[]>{return fn as Quote<()=>[]>}
 export function keep(fn:Quote<()=>unknown>):Quote<()=>never[]>{return fn as Quote<()=>never[]>}
 export function drop(_fn:Quote<()=>unknown>):Quote<number>{return quote{42}}
`;
const header = 'import {retarget,keep,drop} from "./ops.tmacro" with {type:"macro"};';

for (const [kind, input] of [
  ["conditional", "true?()=>[]:function(){return []}"],
  ["comma", "((void 0),()=>[])"],
  ["invocation", "(()=>()=>[])()"],
]) {
  test(`a captured ${kind} cannot silently recontextualize a descendant callback's inferred return`, (t) => {
    const fixture = buildFixture(t, {
      "ops.tmacro": macros,
      "main.ts": header + `\nexport const fn = retarget(${input});`,
    });
    const built = fixture.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, /main\.ts:2:\d+: Captured .*return.*changed when moved/iu);
  });
}

test("nested callbacks survive conditional, comma and invocation when their own native returns stay unchanged", (t) => {
  const fixture = buildFixture(t, {
    "ops.tmacro": macros,
    "main.ts":
      header +
      `
      const a=keep(true?()=>[]:function(){return []});
      const b=keep(((void 0),()=>[])), c=keep((()=>()=>[])());
      console.log(a().length,b().length,c().length,drop(true?()=>[]:()=>[]));`,
  });
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = fixture.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "0 0 0 42");
});

for (const used of [false, true]) {
  test(`a ${used ? "retained" : "dropped"} nested callback with an unprovable recursive return is checked only on demand`, (t) => {
    const fixture = buildFixture(t, {
      "ops.tmacro": `import type {Quote} from "mprog.ts/meta";
        export function park(x:Quote<unknown>):Quote<unknown>{return ${used ? "x" : "quote{42}"}}
        export function trip():Quote<number>{console.error("NESTED_PROOF_TRIP");throw Error("NESTED_PROOF_TRIP")}`,
      "main.ts": `import {park,trip} from "./ops.tmacro" with {type:"macro"};
        type Pair<T>=readonly [T,T];
        type Growing<T>=readonly [T extends string?1:2,Growing<Pair<T>>];
        declare const hidden:Growing<number>;
        const result=park((void 0,()=>{trip();return hidden}));console.log(result);`,
    });
    const built = fixture.build();
    assert.doesNotMatch(built.stderr + built.stdout, /NESTED_PROOF_TRIP/u);
    if (used) {
      assert.equal(built.status, 1, built.stdout);
      assert.match(built.stderr, /main\.ts:5:\d+: Cannot certify captured .*return/iu);
    } else {
      assert.equal(built.status, 0, built.stderr);
      assert.equal(fixture.app().stdout.trim(), "42");
    }
  });
}

for (const [label, result] of [
  ["preserved", "never[]"],
  ["retargeted", "[]"],
]) {
  test(`a ${label} object-literal method keeps its own native inferred result`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": `import type {Quote} from "mprog.ts/meta";
        export function use(x:Quote<{f(v:number):unknown}>):Quote<{f(v:number):${result}}>{
          return x as unknown as Quote<{f(v:number):${result}}>
        }`,
      "main.ts": `import {use} from "./ops.tmacro" with {type:"macro"};
        const obj=use({f(v){void v;return []}});console.log(obj.f(0).length);`,
    });
    const built = app.build();
    if (label === "preserved") {
      assert.equal(built.status, 0, built.stderr);
      assert.equal(app.app().stdout.trim(), "0");
    } else {
      assert.equal(built.status, 1, built.stdout);
      assert.match(built.stderr, /main\.ts:2:\d+: Captured .*return.*changed when moved/iu);
    }
  });
}
