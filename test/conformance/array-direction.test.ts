import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
for (const [label, from, to, input] of [
  ["direct", "number[]", "1[]", "[1]"],
  ["nested", "{xs:number[]}", "{xs:1[]}", "{xs:[1]}"],
  ["masked by a conditional", "number[]", "number[]|1[]", "flag ? [1] : known"],
  ["nested in a conditional", "{xs:number[]}", "{xs:number[]}|{xs:1[]}", "{xs:flag ? [1] : known}"],
  ["record elements", "{value:number}[]", "{value:1}[]", "[{value:flag?1:1}]"],
]) {
  test(`an array cannot narrow in its receiving context (${label})`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": `${meta} export function narrow(x:Quote<${from}>):Quote<${to}>{return x as unknown as Quote<${to}>}`,
      "main.ts": `import {narrow} from "./ops.tmacro" with {type:"macro"};
const flag=Math.random()>0,known:number[]=[1];export const out=narrow(${input});`,
    });
    const built = app.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, /main\.ts:2:\d+: Captured .*array.*changed when moved/iu);
  });
}

test("saved arrays retain their actual original type despite a later same-position decoy", (t) => {
  const f = buildFixture(t, {
    "ops.tmacro": `${meta}
let held:Quote<number[]>|undefined;
export function stash(tag:number,v:Quote<number[]>):Quote<number>{held=v;return quote{42}}
export function replay(tag:number,decoy:Quote<1[]>):Quote<1[]>{if(!held)throw Error("empty");return held as Quote<1[]>}`,
    "a-donor.ts": `import {stash} from "./ops.tmacro" with {type:"macro"};
export const tag=stash(2,[1]);`,
    "main.ts": `import {tag} from "./a-donor.ts";import {replay} from "./ops.tmacro" with {type:"macro"};console.log(tag,replay(2,[1]));`,
  });
  const built = f.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /a-donor\.ts:2:\d+: Captured .*array.*changed when moved/iu);
});

test("ordinary and saved widening preserve effects, bottom and fixed tuple witnesses", (t) => {
  const f = buildFixture(t, {
    "ops.tmacro": `${meta}
let held:Quote<(1|2)[]>|undefined;
export function stash(v:Quote<(1|2)[]>):Quote<number>{held=v;return quote{42}}
export function replay():Quote<number[]>{if(!held)throw Error("empty");return held}
export function wide(v:Quote<(1|2|3)[]>):Quote<number[]>{return v}
export function empty(v:Quote<number[]>):Quote<1[]>{return v as Quote<1[]>}
export function tuple(v:Quote<[1,2]>):Quote<number[]>{return v}
export function fixed(v:Quote<readonly [1,2]>):Quote<readonly number[]>{return v}
export function drop(v:Quote<unknown>):Quote<number>{return quote{7}}`,
    "a-donor.ts": `import {stash} from "./ops.tmacro" with {type:"macro"};export const tag=stash([1,2]);`,
    "main.ts": `import {tag} from "./a-donor.ts";
import {replay,wide,empty,tuple,fixed,drop} from "./ops.tmacro" with {type:"macro"};
let n=0;function get():1{return (++n,1)}
function local(){return wide([get(),2])}
console.log(tag,replay().join(""),local().join(""),n,empty([]).length,tuple([1,2]).join(""),fixed([1,2] as const).join(""),drop([get()]),n);`,
  });
  const built = f.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(f.app().stdout.trim(), "42 12 12 1 0 12 12 7 1");
  assert.doesNotMatch(readFileSync(join(f.root, "dist/main.js"), "utf8"), /arrayPeer/u);
});

test("a failed narrowing leaves the previous CLI publication intact", (t) => {
  const f = buildFixture(t, {
    "ops.tmacro": `${meta}
      export function good(v: Quote<(1|2)[]>):Quote<number[]>{return v}
      export function bad(v: Quote<number[]>):Quote<1[]>{return v as Quote<1[]>}`,
    "main.ts":
      'import {good} from "./ops.tmacro" with {type:"macro"};console.log(good([1,2]).join(""));',
  });
  const before = f.build();
  assert.equal(before.status, 0, before.stderr);
  const output = join(f.root, "dist/main.js");
  const bytes = readFileSync(output);
  writeFileSync(
    join(f.root, "main.ts"),
    'import {bad} from "./ops.tmacro" with {type:"macro"};console.log(bad([1]));',
  );
  const after = f.build();
  assert.equal(after.status, 1, after.stdout);
  assert.match(after.stderr, /Captured array construction changed/u);
  assert.deepEqual(readFileSync(output), bytes);
  assert.equal(f.app().stdout.trim(), "12");
});
