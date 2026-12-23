import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const reflected = `
  import { getTypeArg, type Quote } from "mprog.ts/meta";
  export function twiceTyped<T>(x:Quote<T>):Quote<T>{
    const type = getTypeArg<T>();
    console.log("typed-child");
    return quote { (() => {
      const value: ~{type} = ~{x};
      const copy: ~{type} = value;
      return copy;
    })() };
  }`;
const forward = `
  import type { Quote } from "mprog.ts/meta";
  import { twiceTyped as child } from "./child.tmacro" with { type: "macro" };
  export function forward<T>(x: Quote<T>): Quote<T> { return child<T>(x); }`;

test("a forwarded child type stays bound to the caller across two holes and erased callable use", (t) => {
  const app = buildFixture(t, {
    "child.tmacro": reflected,
    "forward.tmacro": forward,
    "data.ts": `class Item { #mark=0; value(){return this.#mark + 42;} }
      export let reads=0;
      export const packet={get item(){reads++;return new Item();}};`,
    "main.ts": `import {forward as wrap} from "./forward.tmacro" with {type:"macro"};
      import {packet, reads} from "./data.ts";
      export type Forward = typeof wrap;
      const value = wrap(packet.item);
      console.log(value.value(), reads);`,
  });
  const expanded = app.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  assert.equal(expanded.stderr.trim(), "typed-child");
  assert.doesNotMatch(expanded.stdout, /mprog\.ts\/meta|\.tmacro|typed-child/u);
  assert.equal(
    [...expanded.stdout.matchAll(/\bconst\s+[\w$]+\s*:\s*\(typeof packet\.item\)\s*=/gu)].length,
    2,
    "both child type holes use the caller's authentic qualified type",
  );
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.stdout.trim(), "typed-child");
  const emitted = readFileSync(join(app.root, "dist/main.js"), "utf8");
  assert.doesNotMatch(emitted, /\.tmacro|mprog\.ts|typed-child/u);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(
    ran.stdout.trim(),
    "42 1",
    "type witnesses and erased queries must not evaluate the property",
  );
});

test("a deferred child both receives the spliced type and leaves its captured getter unforced", (t) => {
  const app = buildFixture(t, {
    "child.tmacro": `
      import { getTypeArg, type Quote } from "mprog.ts/meta";
      export function category<T>(_x: Quote<T>): Quote<string> {
        const type = getTypeArg<T>(); console.log("category-child");
        return quote { ~{type.kind} };
      }`,
    "outer.tmacro": `
      import { getTypeArg, type Quote } from "mprog.ts/meta";
      import { category as chosen } from "./child.tmacro" with {type:"macro"};
      export function outer<T>(value: Quote<T>): Quote<string> {
        const type = getTypeArg<T>();
        return quote { chosen<~{type}>(~{value}) };
      }`,
    "main.ts": `import {outer} from "./outer.tmacro" with {type:"macro"};
      const chosen=<T>(_x:T)=>"wrong-local";
      let reads=0;
      const packet={get value():number {reads++; return 1;}};
      console.log(outer(packet.value), reads);`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.stdout.trim(), "category-child");
  const emitted = readFileSync(join(app.root, "dist/main.js"), "utf8");
  assert.doesNotMatch(emitted, /\.tmacro|mprog\.ts|category-child/u);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "number 0");
});
