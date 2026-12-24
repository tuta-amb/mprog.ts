import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type { Quote } from "mprog.ts/meta";';
const marked = 'import { same, drop } from "./flow.tmacro" with { type: "macro" };';
const operations = (keep: boolean) => `${meta}
  export function same<T>(v: Quote<T>): Quote<T> { console.log("same"); return v; }
  export function drop(x: Quote<string>): Quote<number> {
    console.log("drop"); return quote { ${keep ? "(~{x},0)" : "0"} };
  }`;
const application = `${marked}
  let x: "a" | "b" = "a";
  export const result = same<"b">((drop(x = "b"), x));
  console.log(result);`;

test("the final uncast parent operand is checked after surviving child macros settle", (t) => {
  const built = buildFixture(t, {
    "flow.tmacro": operations(false),
    "main.ts": application,
  }).build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /main\.ts\(3,\d+\): error TS(?:2322|2345|2769):/u);
  assert.match(built.stderr, /'"a"' is not assignable to (?:parameter of )?type '"b"'/u);
  assert.deepEqual(built.stdout.trim().split(/\r?\n/u), ["same", "drop"]);
});

test("a surviving child assignment keeps its parent proof valid without invoking either builder twice", (t) => {
  const app = buildFixture(t, { "flow.tmacro": operations(true), "main.ts": application });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(built.stdout.trim().split(/\r?\n/u), ["same", "drop"]);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "b");
});
