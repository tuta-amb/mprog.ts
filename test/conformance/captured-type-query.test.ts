import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const owners = {
  "a.ts": 'export class Packet {kind:"a"="a";private a=1}',
  "b.ts": 'export class Packet {kind:"b"="b";private b=2}',
};
const saved = `import type {Quote} from "mprog.ts/meta";
  let held:Quote<unknown>|undefined;
  export function stash(v:Quote<unknown>):Quote<number>{held=v;return quote{7}}
  export function replay():Quote<unknown>{if(!held)throw Error("empty");return held}
  export function trip():Quote<number>{console.error("TYPE_QUERY_TRIP");throw Error("TYPE_QUERY_TRIP")}
  export function guardedReplay():Quote<unknown>{const value=held;if(!value)throw Error("empty");return quote{([~{value},trip()])}}
`;
const imports = `import {Packet as A} from "./a.ts";import {Packet as B} from "./b.ts";
  import {stash,replay,guardedReplay} from "./ops.tmacro" with {type:"macro"};`;
const hold = `console.log(stash(()=>{type Alias={v:typeof x};const a={v:x} as Alias;[a]}));`;

test("a saved local alias keeps the actual selected native type query in its original branch", (t) => {
  const app = buildFixture(t, {
    ...owners,
    "ops.tmacro": saved,
    "main.ts": `${imports}
      let x:A|B=new A();if(x.kind==="a"){${hold}console.log(typeof replay())}`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "7\nfunction");
});

test("a retained native type query cannot change to a same-named nominal type, even before residual effects", (t) => {
  const app = buildFixture(t, {
    ...owners,
    "ops.tmacro": saved,
    "main.ts": `${imports}
      let x:A|B=new A();if(x.kind==="a"){${hold}console.log(typeof replay())}`,
  });
  const old = app.build();
  assert.equal(old.status, 0, old.stderr);
  const output = join(app.root, "dist/main.js");
  const bytes = readFileSync(output);
  writeFileSync(
    join(app.root, "main.ts"),
    `${imports}
    let x:A|B=Math.random()>0?new A():new B();
    if(x.kind==="a"){${hold}}else{console.log(guardedReplay())}`,
  );
  const rejected = app.build();
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.match(rejected.stderr, /main\.ts:4:\d+: Captured .*type query.*changed when moved/iu);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /TYPE_QUERY_TRIP/u);
  assert.deepEqual(readFileSync(output), bytes);
});

for (const used of [false, true]) {
  test(`an unprovable native type query is ${used ? "required on survival" : "inert when dropped"}`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": `import type {Quote} from "mprog.ts/meta";
        export function park(v:Quote<unknown>):Quote<unknown>{return ${used ? "v" : "quote{42}"}}
        export function trip():Quote<number>{console.error("TYPE_QUERY_TRIP");throw Error("TYPE_QUERY_TRIP")}`,
      "main.ts": `import {park,trip} from "./ops.tmacro" with {type:"macro"};
        type Pair<T>=readonly[T,T];
        type Growing<T>=readonly[T extends string?1:2,Growing<Pair<T>>];
        declare const x:Growing<number>;
        const result=park(()=>{type Alias=typeof x;const a:Alias|undefined=undefined;trip();void a;});
        console.log(result);`,
    });
    const built = app.build();
    assert.doesNotMatch(built.stdout + built.stderr, /TYPE_QUERY_TRIP/u);
    if (used) {
      assert.equal(built.status, 1, built.stdout);
      assert.match(built.stderr, /main\.ts:5:\d+: Cannot certify captured .*type query/iu);
    } else {
      assert.equal(built.status, 0, built.stderr);
      assert.equal(app.app().stdout.trim(), "42");
    }
  });
}
