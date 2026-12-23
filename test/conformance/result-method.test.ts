import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type { Quote } from "mprog.ts/meta";';
const input = 'import { keep } from "./ops.tmacro" with { type:"macro" };\n';
test("a rebuilt anonymous object retains its own generic method and receiver", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": meta + "export function keep<T>(value:Quote<T>):Quote<T>{return value;}",
    "main.ts":
      input +
      `export const box=keep({v:7, read<T extends string>(s:T):[number,T]{return [this.v,s]}});
    const typed:[number,"ok"]=box.read("ok");
    console.log(typed.join(" "));`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "7 ok");
});

test("matching method names do not make two private result declarations the same", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro":
      meta +
      `interface Private {v:number} export function keep(): Quote<{ read(): Private }> {
      return quote { ({read(){return {v:7}}}) }; }`,
    "main.ts": input + "interface Private {v:number} console.log(keep().read().v);",
  });
  const built = app.build();
  assert.notEqual(built.status, 0);
  assert.match(built.stderr, /declared result|nameable|cannot express/iu);
});

test("an inferred inline callable retains its checked generic and ordinary signatures", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": meta + "export function keep<T>(value:Quote<T>):Quote<T>{return value;}",
    "main.ts":
      input +
      `export const plus=keep((n:number)=>n+1);
    export const choose=keep(function choose<T extends string>(x:T, ...rest:T[]):T { return rest[0] ?? x; });
    const leaf: "leaf"=choose("leaf");
    if(false) {
      // @ts-expect-error The macro didn't turn the result into Function or any.
      plus("41");
      // @ts-expect-error The native string constraint survives.
      choose(42);
    }
    console.log(plus(41), leaf);`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "42 leaf");
});
