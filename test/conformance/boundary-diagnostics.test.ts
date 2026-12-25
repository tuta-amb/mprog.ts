import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const source = `import type { Quote } from "mprog.ts/meta";
  console.log("builder initialized");
  export function drop(n: Quote<number>): Quote<number> { return quote { 7 }; }
  export function wrong<T>(): Quote<T> { return quote { ({x: 17}) } as unknown as Quote<T>; }
  export function inside<T>(): Quote<T> { return quote { ({
    // @ts-ignore
    n: "wrong" as string | number
  }) } as unknown as Quote<T>; }
  export function recovery<T>(): Quote<T> { return quote { ({
    // @ts-ignore
    n: ({}).missing
  }) } as unknown as Quote<T>; }
  export function right(): Quote<{n: number}> { return quote { ({n: 42}) }; }
  export function outer(v: {n: number}): Quote<number> { console.log("outer entered"); return quote { ~{v.n} }; }`;
const header =
  'import {drop,wrong,right,inside,recovery,outer} from "./m.tmacro" with {type:"macro"};';
const project = (main: string) => ({ "m.tmacro": source, "main.ts": main });

for (const directive of ["// @ts-ignore", "// @ts-expect-error", "// @ts-nocheck"]) {
  test(`${directive} cannot certify a wrong syntax-mode input or initialize its module`, (t) => {
    const bad = 'drop("not a number");';
    const app = buildFixture(
      t,
      project(
        directive === "// @ts-nocheck"
          ? `${directive}\n${header}\n${bad}`
          : `${header}\n${directive}\n${bad}`,
      ),
    );
    const result = app.build();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /TS2345/u);
    assert.doesNotMatch(result.stdout, /builder initialized/u);
  });
}

test("a suppressed dishonest structural child is rejected before its outer builder runs", (t) => {
  const app = buildFixture(
    t,
    project(`${header}
    type Shape = { n: number };
    // @ts-ignore
    outer(wrong<Shape>());`),
  );
  const result = app.build();
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stderr,
    /^mprog: main\.ts:4:11: wrong: m\.tmacro:4:49:.*error TS(?:2345|2741|2769):/u,
  );
  assert.match(
    result.stderr,
    /Property 'n' is missing in type .*x: number.*required in type 'Shape'/u,
  );
  assert.doesNotMatch(result.stderr, /\.staged-project/u);
  assert.doesNotMatch(result.stdout, /outer entered/u);
});

test("a directive inside generated syntax cannot hide a bad property from the check-only witness", (t) => {
  const app = buildFixture(t, project(`${header}\nouter(inside<{n: number}>());`));
  const result = app.build();
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stderr,
    /^mprog: main\.ts:2:7: inside: m\.tmacro:5:50:.*error TS(?:2322|2345|2769):/u,
  );
  assert.match(result.stderr, /Type 'string' is not assignable to type 'number'/u);
  assert.doesNotMatch(result.stderr, /\.staged-project/u);
  assert.doesNotMatch(result.stdout, /outer entered/u);
});

test("unrelated intentional TS errors remain suppressed even on a valid macro line", (t) => {
  const app = buildFixture(
    t,
    project(`${header}
    // @ts-expect-error independent negative type test
    type Missing = [1][99];
    // @ts-ignore independent assignment, not the following macro call
    const marker: number = "string"; console.log(outer(right()));
  `),
  );
  const result = app.build();
  assert.equal(result.status, 0, result.stderr);
  const runtime = app.app();
  assert.equal(runtime.status, 0, runtime.stderr);
  assert.equal(runtime.stdout.trim(), "42");
});

test("an error-recovery type inside generated syntax cannot make a proof pass", (t) => {
  const app = buildFixture(t, project(`${header}\nouter(recovery<{n:number}>());`));
  const result = app.build();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /TS2339/u);
  assert.doesNotMatch(result.stdout, /outer entered/u);
});
