import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

test("each var pattern occurrence keeps its own property key, irrespective of the symbol's first declaration", (t) => {
  const forms = [
    "var n=10;const r:Record<string,number>={n:30};var {n=78}=r;return n;",
    "const a:Record<string,number>={n:10},b:Record<string,number>={n:30};var {n=1}=a;var {n=2}=b;return n;",
    "var n=10;const r:Record<string,number>={n:30};var {n:n=78}=r;return n;",
    "var n=10;const r:Record<string,number>={};var {n=78}=r;return n;",
    "var n=10;const r:{nested:Record<string,number>}={nested:{n:30}};var {nested:{n=78}}=r;return n;",
  ];
  const expressions = forms.map((s) => `(()=>{${s}})()`).join(",");
  const app = buildFixture(t, {
    "main.ts": `import {make} from "./m.tmacro" with {type:"macro"};console.log(JSON.stringify([[${expressions}],make()]));`,
    "m.tmacro": `import type {Quote} from "mprog.ts/meta";export function make():Quote<number[]>{return quote{[${expressions}]};}`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  const [native, expanded] = JSON.parse(ran.stdout);
  assert.deepEqual(native, [30, 30, 30, 78, 30]);
  assert.deepEqual(expanded, native);
});
