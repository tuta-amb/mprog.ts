import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
for (const [tag, original, result, input] of [
  ["empty property", "{xs:unknown[]}", "{xs:[]}", "{xs:[]}"],
  ["nonempty property", "{xs:unknown}", "{xs:[number,number]}", "{xs:[1,2]}"],
  ["direct nonempty", "number[]", "[number]", "[1]"],
]) {
  test(`a captured ${tag} array cannot gain a fixed tuple shape`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": `${meta} export function narrow(x:Quote<${original}>):Quote<${result}>{
        return x as unknown as Quote<${result}>
      }`,
      "main.ts": `import {narrow} from "./ops.tmacro" with {type:"macro"};
        export const out=narrow(${input});`,
    });
    const built = app.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, /main\.ts:2:\d+: Captured .*array.*changed when moved/iu);
  });
}

test("array shape evidence is compatible with ordinary covariant and tuple widening", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `${meta}
      export function wider(v:Quote<(1|2)[]>):Quote<number[]>{return v}
      export function tuple(v:Quote<[number,number]>):Quote<number[]>{return v}
      export function fixed(v:Quote<readonly [1,2]>):Quote<readonly number[]>{return v}
      export function row(v:Quote<{xs:number[]}>):Quote<{xs:(number|string)[]}>{return v}
      export function callback(v:Quote<()=>unknown>):Quote<()=>number[]>{return v as Quote<()=>number[]>}
    `,
    "main.ts": `import {wider,tuple,fixed,row,callback} from "./ops.tmacro" with {type:"macro"};
      console.log(wider([1,2]).join(""),tuple([1,2]).length,fixed([1,2] as const).length,
        row({xs:[1,2]}).xs.length,callback(()=>[])().length);`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "12 2 2 2 0");
});

test("fixed-shape replay of a saved array points to its original literal in another file", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `${meta}
      let saved:Quote<unknown> | undefined;
      export function stash(x:Quote<{xs:number[]}>):Quote<number>{saved=x;return quote{42}}
      export function replay():Quote<{xs:[number,number]}>{if(!saved)throw Error("missing");return saved as Quote<{xs:[number,number]}>}
    `,
    "a-donor.ts": `import {stash} from "./ops.tmacro" with {type:"macro"};
      export const tag=stash({xs:[1,2]});`,
    "main.ts":
      'import {tag} from "./a-donor.ts";import {replay} from "./ops.tmacro" with {type:"macro"};console.log(tag,replay());',
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /a-donor\.ts:2:\d+: Captured .*array.*changed when moved/iu);
});
