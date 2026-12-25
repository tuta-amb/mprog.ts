import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

test("overflowing scalar literals retain native residual types and runtime-neutral values", (t) => {
  const fixture = buildFixture(t, {
    "kind.tmacro":
      'import {getTypeArg,type Quote} from "mprog.ts/meta";export function kind<T extends number>(x:Quote<T>):Quote<string>{return quote{~{getTypeArg<T>().kind}}}',
    "ops.tmacro": `
      import type {Quote} from "mprog.ts/meta";
      import {kind} from "./kind.tmacro" with {type:"macro"};
      export function numbers():Quote<[number,number,number,number,string,string]> {
        const positive=quote{~{1e309}};
        const negative=quote{~{-1e309}};
        return quote{[~{positive},~{negative},~{-0},~{NaN},kind(~{positive}),kind(~{negative})]};
      }`,
    "main.ts": `
      import {numbers} from "./ops.tmacro" with {type:"macro"};
      const Infinity=0, NaN=0;
      const n=numbers();
      console.log(JSON.stringify([
        n[0]===1/0, n[1]===-1/0, Object.is(n[2],-0), Number.isNaN(n[3]),
        n[4], n[5], Infinity, NaN
      ]));`,
  });
  const build = fixture.build();
  assert.equal(build.status, 0, build.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  // The residual selection proves that both overflows are still native
  // literal types. Actual output also proves sign, NaN and caller globals.
  assert.deepEqual(JSON.parse(app.stdout), [true, true, true, true, "literal", "literal", 0, 0]);
});
