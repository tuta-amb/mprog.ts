import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type { Quote } from "mprog.ts/meta";';
test("replaying a saved inline callback checks the original argument, not the later macro's same ordinal", (t) => {
  const app = buildFixture(t, {
    "macros.tmacro":
      meta +
      `
      let held:Quote<(n:number)=>number> | undefined;
      export function stash(_tag:number, callback:Quote<(n:number)=>number>):Quote<number>{
        held=callback;return quote{0};
      }
      export function replay():Quote<(n:number)=>number>{if(!held)throw Error("missing");return held;}
      export function decoy(_tag:number, _other:Quote<(s:string)=>string>):Quote<(n:number)=>number>{
        if(!held)throw Error("missing");return held;
      }`,
    "a-donor.ts":
      'import {stash} from "./macros.tmacro" with {type:"macro"};export const stored=stash(7,n=>n*2);',
    "main.ts": `import {stored} from "./a-donor.ts";
      import {replay,decoy} from "./macros.tmacro" with {type:"macro"};
      const first=replay(), second=decoy(9,s=>s.toUpperCase());
      console.log(stored,first(21),second(8));`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "0 42 16");
});

test("replay cannot retarget a saved callback's contextual type to a same-shaped private name", (t) => {
  const app = buildFixture(t, {
    "macros.tmacro":
      meta +
      `
      let held:Quote<unknown> | undefined;
      export function stash<T>(callback:Quote<(v:T)=>number>):Quote<number>{held=callback;return quote{0}}
      export function replay():Quote<unknown>{if(!held)throw Error("missing");return held}`,
    "a-donor.ts": `import {stash} from "./macros.tmacro" with {type:"macro"};
      interface Payload{n:number};export const stored=stash<Payload>(v=>v.n);`,
    "main.ts": `import {stored} from "./a-donor.ts"; import {replay} from "./macros.tmacro" with {type:"macro"};
      interface Payload{n:number};const wrong:Payload={n:1};console.log(stored,wrong,replay());`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /cannot reify|changed.*native declaration bindings/iu);
});
