import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const use = 'import {same} from "./ops.tmacro" with {type:"macro"};';
const body = `
export const str=same("hi"), num=same(4), big=same(7n), bit=same(true), fixed=same("hi" as const);
let copy=str, other=num, b=big, flag=bit, unchanged=fixed;
copy="bye"; other=12; b=99n; flag=false;
// @ts-expect-error An explicitly non-widening literal stays non-widening.
unchanged="bye";
console.log(copy,other,b.toString(),flag);`;
const meta = 'import {type Quote,getTypeArg} from "mprog.ts/meta";';
function verify(t: TestContext, files: Record<string, string>, expected: string) {
  const p = buildFixture(t, files);
  const built = p.build();
  assert.equal(built.status, 0, built.stderr);
  const app = p.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), expected);
}
test("a generic literal result retains native widening, including a later mutable copy", (t) => {
  verify(t, { "main.ts": "function same<T>(x:T):T{return x;}" + body }, "bye 12 99 false");
  verify(
    t,
    {
      "ops.tmacro": meta + "export function same<T>(x:Quote<T>):Quote<T>{return x;}",
      "main.ts": use + body,
    },
    "bye 12 99 false",
  );
});
test("a widening literal seal preserves the actual value and all effects of a generated expression", (t) => {
  verify(
    t,
    {
      "ops.tmacro":
        meta +
        `
    export function same<T>(x:Quote<T>):Quote<T>{
      const t=getTypeArg<T>(); return quote { (~{x}, "actual value" as unknown as ~{t}) };
    }`,
      "main.ts":
        use +
        `
    const events:string[]=[]; export const value=same((events.push("one"),"typed value"));
    let copy=value; copy="other";
    console.log(value,events.join(),copy);`,
    },
    "actual value one other",
  );
});
