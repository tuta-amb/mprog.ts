import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
for (const [label, original, result, initializer] of [
  ["number", "number", "1", "1"],
  ["string", "string", '"one"', '"one"'],
  ["parenthesized negative", "number", "-1", "(-1)"],
  ["bigint", "bigint", "1n", "1n"],
  ["negative bigint", "bigint", "-1n", "-1n"],
]) {
  test(`a captured ${label} property cannot silently narrow its original native type`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": `${meta}
        export function narrower(q:Quote<{xs:${original}}>):Quote<{xs:${result}}>{
          return q as unknown as Quote<{xs:${result}}>
        }`,
      "main.ts": `import {narrower} from "./ops.tmacro" with {type:"macro"};
        export const actual=narrower({xs:${initializer}});`,
    });
    const built = app.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, /main\.ts:2:\d+: Captured .*property.*changed when moved/iu);
  });
}

test("literal property widening preserves genuine runtime values, native bool and ordinary flow", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `${meta}
      export function num(q:Quote<{xs:1}>):Quote<{xs:number}>{return q}
      export function str(q:Quote<{xs:"one"}>):Quote<{xs:string}>{return q}
      export function flag(q:Quote<{xs:true}>):Quote<{xs:boolean}>{return q}
      export function obj(q:Quote<{xs:number}>):Quote<{xs:number}>{return q}
      export function method(q:Quote<{f():number}>):Quote<{f():number}>{return q}
      export function arr(q:Quote<{xs:number[]}>):Quote<{xs:number[]}>{return q}
    `,
    "main.ts": `import {num,str,flag,obj,method,arr} from "./ops.tmacro" with {type:"macro"};
      let xs:number=1;
      console.log(num({xs:1}).xs,str({xs:"one"}).xs,flag({xs:true}).xs,obj({xs}).xs,
        obj({xs:xs}).xs,method({f(){return xs}}).f(),arr({xs:[1,2]}).xs.length);`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "1 one true 1 1 1 2");
});

for (const [label, ret, status] of [
  ["selected later spread", "{xs:1}", 1],
  ["selected later spread unchanged", "{xs:number}", 0],
]) {
  test(`the actually selected own property survives ${label}`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": `${meta}
        export function result(v:Quote<{xs:number}>):Quote<${ret}>{return v as unknown as Quote<${ret}>}`,
      "main.ts": `import {result} from "./ops.tmacro" with {type:"macro"};
        const source={xs:9};console.log(result({...source,xs:1}).xs);`,
    });
    const built = app.build();
    assert.equal(built.status, status, built.stderr || built.stdout);
    if (status === 1) {
      assert.match(built.stderr, /Captured .*property.*changed when moved/iu);
    } else {
      assert.equal(app.app().stdout.trim(), "1");
    }
  });
}

test("a saved primitive property cannot narrow by replaying in a different caller", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `${meta}
      let saved:Quote<unknown>|undefined;
      export function stash(v:Quote<{xs:number}>):Quote<number>{saved=v;return quote{42}}
      export function replay():Quote<{xs:1}>{if(!saved)throw Error("missing");return saved as Quote<{xs:1}>}`,
    "a-donor.ts": `import {stash} from "./ops.tmacro" with {type:"macro"};
      export const tag=stash({xs:1});`,
    "main.ts":
      'import {tag} from "./a-donor.ts";import {replay} from "./ops.tmacro" with {type:"macro"};console.log(tag,replay());',
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /a-donor\.ts:2:\d+: Captured .*property.*changed when moved/iu);
});

test("dropping a property capture never demands residual effects", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `${meta}
      export function drop(v:Quote<unknown>):Quote<number>{void v;return quote{42}}
      export function trip():Quote<number>{console.error("SCALAR_TRIP");throw Error("SCALAR_TRIP")}`,
    "main.ts":
      'import {drop,trip} from "./ops.tmacro" with {type:"macro"};console.log(drop({xs:1, other:trip()}));',
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.doesNotMatch(built.stdout + built.stderr, /SCALAR_TRIP/u);
  assert.equal(app.app().stdout.trim(), "42");
});

test("Boolean admitted under unknown keeps the native intrinsic boolean type, not literal true", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `${meta}
      export function narrow(v:Quote<unknown>):Quote<{xs:true}>{return v as Quote<{xs:true}>}`,
    "main.ts":
      'import {narrow} from "./ops.tmacro" with {type:"macro"};export const flag=narrow({xs:true});',
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /Captured .*property.*changed when moved/iu);
});

test("an already literal Boolean contextual argument may remain true or widen", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `${meta}
      export function exact(v:Quote<{xs:boolean}>):Quote<{xs:true}>{return v as Quote<{xs:true}>}
      export function widen(v:Quote<{xs:true}>):Quote<{xs:boolean}>{return v}`,
    "main.ts":
      'import {exact,widen} from "./ops.tmacro" with {type:"macro"};console.log(exact({xs:true}).xs,widen({xs:true}).xs);',
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "true true");
});

test("a genuine negative bigint literal property may widen to intrinsic bigint", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `${meta}
      export function widen(v:Quote<{xs:-1n}>):Quote<{xs:bigint}>{return v}`,
    "main.ts":
      'import {widen} from "./ops.tmacro" with {type:"macro"};console.log(widen({xs:-1n}).xs);',
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "-1n");
});
