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

const emptyMacro = `${meta}
  export function retain(fn:Quote<()=>unknown>):Quote<()=>never[]>{return fn as Quote<()=>never[]>}
`;

test("an inline callback's genuinely inferred empty array stays never[], not an empty tuple", (t) => {
  const app = buildFixture(t, {
    "macros.tmacro": emptyMacro,
    "main.ts": `import {retain} from "./macros.tmacro" with {type:"macro"};
      const fn=retain(()=>[]), values=fn();
      const checked:never[]=values;
      // @ts-expect-error An array of never is not a zero-length tuple.
      const wrong:[]=values; console.log(checked.length,wrong.length);`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "0 0");
});

// The formal may describe a broad return, no callable at all, or a generic.
// None of those descriptions is a replacement for the argument's native type.
for (const [generic, formal] of [
  ["", "()=>unknown"],
  ["", "()=>never[]"],
  ["", "()=>unknown[]"],
  ["", "()=>number[]"],
  ["", "()=>void"],
  ["", "unknown"],
  ["", "any"],
  ["<T>", "T"],
]) {
  test(`a captured callback's inferred empty array cannot become a tuple under Quote<${formal}>`, (t) => {
    const app = buildFixture(t, {
      "macros.tmacro": `${meta}
        export function retarget${generic}(fn:Quote<${formal}>):Quote<()=>[]>{
          return fn as unknown as Quote<()=>[]>
        }`,
      "main.ts":
        'import {retarget} from "./macros.tmacro" with {type:"macro"};export const fn=retarget(()=>[]);',
    });
    const built = app.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, /not assignable|TS2352/iu);
  });
}

const secretMacros = `${meta}
  let held:Quote<unknown>|undefined;
  export function stash<T>(_seed:Quote<T>,fn:Quote<()=>T>):Quote<number>{held=fn;return quote{42}}
  export function replay():Quote<unknown>{if(!held)throw Error("not saved");return held}
`;
const secretFiles = {
  "macros.tmacro": secretMacros,
  "secret.ts":
    "class Hidden{private brand=1;value=42}export function get():Hidden{return new Hidden()}",
  "a-donor.ts": `import {stash} from "./macros.tmacro" with {type:"macro"};
    import {get} from "./secret.ts";
    const h=get(); export const parked=stash(h,()=>h);`,
};

test("an inaccessible inline type can stay dormant without forcing its receipt", (t) => {
  const app = buildFixture(t, {
    ...secretFiles,
    "main.ts": 'import {parked} from "./a-donor.ts";console.log(parked);',
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "42");
});

test("a surviving uncertifiable inline reports its original argument rather than dropping proof", (t) => {
  const app = buildFixture(t, {
    ...secretFiles,
    "main.ts":
      'import {parked} from "./a-donor.ts";import {replay} from "./macros.tmacro" with {type:"macro"};console.log(parked,replay());',
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /a-donor\.ts:3:\d+: cannot certify.*inline/iu);
});
