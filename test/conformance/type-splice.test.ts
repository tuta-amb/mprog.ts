import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../../src/api.ts";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import {getTypeArg, type Quote} from "mprog.ts/meta";';
const use = 'import {check} from "./ops.tmacro" with {type:"macro"};';

test("authored application types retain source syntax, scope and grouping at every type hole", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": meta + `
      export function check<T>(value: Quote<T>): Quote<number> {
        const w = getTypeArg<T>();
        return quote { (() => {
          type Choice = never;
          const row: ~{w}[] = [~{value}];
          const again: ~{w} | undefined = row[0];
          return Number(again !== undefined);
        })() };
      }`,
    "main.ts": use + `
      import * as M from "./model.ts";
      type Choice = string;
      function demo<T>(v:T) { return check<T>(v); }
      console.log(check<Choice /* source 🦊 */ | typeof M.token>("text"),
        check<import("./model.ts").Box<number>>({v:2}), demo(42));`,
    "model.ts": 'export const token = Symbol(); export interface Box<T> {v:T}',
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "1 1 1");
  const expanded = app.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  assert.ok(expanded.stdout.split("Choice /* source 🦊 */ | typeof M.token").length >= 3);
  assert.doesNotMatch(expanded.stdout, /import\(["'](?:[A-Za-z]:[/\\]|\/)/u);
});

test("a private field type can use the caller's accessible indexed type without inventing a declaration", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": meta + `
      export function check<T>(obj:Quote<T>):Quote<number> {
        const field = getTypeArg<T>().fields.find(f=>f.name === "item");
        if (!field) throw new Error("expected an item");
        return quote { (()=> {
          const value: ~{field.type} | null = null; void value;
          return Number(!!~{obj});
        })() };
      }`,
    "main.ts": use + `
      import {box} from "./library.ts"; import type {Other} from "./other.ts";
      type Hidden = Other;
      export const n = check(box);
      console.log(n);`,
    "library.ts": 'interface Hidden {v:number} export const box:{item:Hidden} = {item:{v:1}};',
    "other.ts": 'export interface Other {v:number}',
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "1");
  const expanded = app.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  assert.match(expanded.stdout, /typeof box\)\["item"\]/u);
});

test("type-query operands retain their actual receiver even when a new receiver is assignable", async () => {
  const input = {
    entry: "main.ts",
    files: {
      "ops.tmacro": meta + `
        export function check<T>():Quote<number> {
          const w=getTypeArg<T>();
          return quote { (function(this: {n:number}) {
            const item: ~{w} | undefined = undefined; void item; return 1;
          }).call({n:4}) };
        }`,
      "main.ts": use + `
        export function app(this: {n:number}) { return check<typeof this>(); }`,
    },
  };
  await assert.rejects(compileProject(input), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, /type (?:hole|splice|witness)|reif/iu);
    assert.match(e.message, /main\.ts:\d+:\d+/u);
    assert.match(e.message, /ops\.tmacro:\d+:\d+/u);
    return true;
  });
});

test("discarding a private type requirement does not ask for a source representation", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": meta + `
      export function check<T>(_v:Quote<T>):Quote<number> {
        const w=getTypeArg<T>(); void (quote { null as ~{w} | null });
        return quote { 42 };
      }`,
    "main.ts": use + 'import {read} from "./model.ts"; console.log(check(read()));',
    "model.ts": 'interface Hidden {n:number} export function read():Hidden{return {n:9}}',
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "42");
});
