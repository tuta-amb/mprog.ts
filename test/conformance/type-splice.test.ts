import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../../src/api.ts";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import {getTypeArg, type Quote} from "mprog.ts/meta";';
const use = 'import {check} from "./ops.tmacro" with {type:"macro"};';

test("authored application types retain source syntax, scope and grouping at every type hole", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro":
      meta +
      `
      export function check<T>(value: Quote<T>): Quote<number> {
        const w = getTypeArg<T>();
        return quote { (() => {
          type Choice = never;
          const row: ~{w}[] = [~{value}];
          const again: ~{w} | undefined = row[0];
          return Number(again !== undefined);
        })() };
      }`,
    "main.ts":
      use +
      `
      import * as M from "./model.ts";
      type Choice = string;
      function demo<T>(v:T) { return check<T>(v); }
      console.log(check<Choice /* source 🦊 */ | typeof M.token>("text"),
        check<import("./model.ts").Box<number>>({v:2}), demo(42));`,
    "model.ts": "export const token = Symbol(); export interface Box<T> {v:T}",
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
    "ops.tmacro":
      meta +
      `
      export function check<T>(obj:Quote<T>):Quote<number> {
        const field = getTypeArg<T>().fields.find(f=>f.name === "item");
        if (!field) throw new Error("expected an item");
        return quote { (()=> {
          const value: ~{field.type} | null = null; void value;
          return Number(!!~{obj});
        })() };
      }`,
    "main.ts":
      use +
      `
      import {box} from "./library.ts"; import type {Other} from "./other.ts";
      type Hidden = Other;
      export const n = check(box);
      console.log(n);`,
    "library.ts": "interface Hidden {v:number} export const box:{item:Hidden} = {item:{v:1}};",
    "other.ts": "export interface Other {v:number}",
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
      "ops.tmacro":
        meta +
        `
        export function check<T>():Quote<number> {
          const w=getTypeArg<T>();
          return quote { (function(this: {n:number}) {
            const item: ~{w} | undefined = undefined; void item; return 1;
          }).call({n:4}) };
        }`,
      "main.ts":
        use +
        `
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
    "ops.tmacro":
      meta +
      `
      export function check<T>(_v:Quote<T>):Quote<number> {
        const w=getTypeArg<T>(); void (quote { null as ~{w} | null });
        return quote { 42 };
      }`,
    "main.ts": use + 'import {read} from "./model.ts"; console.log(check(read()));',
    "model.ts": "interface Hidden {n:number} export function read():Hidden{return {n:9}}",
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "42");
});

for (const nested of [false, true]) {
  test(`an inferred typeof this ${nested ? "rejects a same-typed new receiver" : "keeps its receiver in an arrow"}`, async () => {
    const body = nested ? "function(this:{n:number})" : "() =>";
    const input = {
      entry: "main.ts",
      files: {
        "ops.tmacro":
          meta +
          `export function check<T>(_arg: Quote<T>): Quote<number> {
          const w=getTypeArg<T>(); return quote { (${body} {
            const temp: ~{w} | null = null; void temp; return 7;
          }).call({n:1}) };
        }`,
        "main.ts": use + " export function test(this:{n:number}){return check(this);}",
      },
    };
    if (!nested) {
      const result = await compileProject(input);
      assert.match(result.expanded["main.ts"], /typeof this/u);
    } else {
      await assert.rejects(
        compileProject(input),
        /ops\.tmacro:\d+:\d+: type splice: Captured owner of 'this' changed/u,
      );
    }
  });
}

test("binding evidence follows an inferred qualified value across its conversion to a type query", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro":
      meta +
      `export function check<T>(v:Quote<T>):Quote<number> {
      const w=getTypeArg<T>(); return quote { (()=>{const x: ~{w} = ~{v}; return Number(!!x);})() };
    }`,
    "main.ts": use + 'import * as M from "./model.ts"; console.log(check(M /* authored */ .obj));',
    "model.ts": "export const obj:{x:1}={x:1};",
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const expanded = app.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  assert.match(expanded.stdout, /typeof M \/\* authored \*\/ .obj/u);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "1");
});

for (const source of ["union", "intersection", "symbol-field"] as const) {
  test(`a named type selected through ${source} reflection retains its native declaration`, (t) => {
    const pick =
      source === "symbol-field"
        ? "t.fields.find(f=>f.name === undefined)?.type"
        : 't.members.find(part => part.fields.some(f=>f.name === "score"))';
    const row = {
      union: "Other | Visible",
      intersection: "Other & Visible",
      "symbol-field": "{[key]: Visible}",
    }[source];
    const app = buildFixture(t, {
      "ops.tmacro":
        meta +
        `export function check<T>():Quote<number> {
        const t=getTypeArg<T>(); const part=${pick};
        if (!part) throw new Error("member not found");
        return quote { (()=>{const v: ~{part} | null = null; void v; return 12;})() };
      }`,
      "main.ts":
        use +
        `import type {Item as Visible} from "./model.ts";
        interface Other {active: boolean} declare const key:unique symbol;
        console.log(check<${row}>());`,
      "model.ts": "export interface Item {score:number}",
    });
    const built = app.build();
    assert.equal(built.status, 0, built.stderr);
    const run = app.app();
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "12");
    const expanded = app.expand();
    assert.equal(expanded.status, 0, expanded.stderr);
    assert.match(expanded.stdout, /\(Visible\)/u);
  });
}

test("a member position is not a proof for two instantiations of the same union declaration", async () => {
  const input = {
    entry: "main.ts",
    files: {
      "ops.tmacro":
        meta +
        `export function check<T>():Quote<number> {
      const selected = getTypeArg<T>().members.find(m=>m.fields.some(f=>f.type.value === "chosen"));
      if (!selected) throw new Error("no chosen member");
      return quote { (()=>{const x: ~{selected} | null=null; void x; return 1;})() };
    }`,
      "main.ts": use + `interface Box<T>{v:T} export const x=check<Box<"other">|Box<"chosen">>();`,
    },
  };
  // If evidence cannot distinguish two candidates, stopping is preferable
  // to selecting whichever constituent happens to be enumerated first.
  await assert.rejects(compileProject(input), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /main\.ts:\d+:\d+/u);
    assert.match(error.message, /ops\.tmacro:\d+:\d+/u);
    assert.match(error.message, /reify this type splice/u);
    return true;
  });
});

test("a nested residual before a reflected type shifts neither its identity nor its application effects", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro":
      meta +
      `
      export function mark<T>(arg:Quote<number>):Quote<number> {
        console.log("mark"); const w=getTypeArg<T>();
        return quote { (()=>{ const n=~{arg}; const check: ~{w} | undefined=undefined; void check; return n;})() };
      }
      export function shorten(_text:Quote<string>):Quote<number>{console.log("shorten");return quote{21};}
      export function twice(x:Quote<number>):Quote<number>{return quote{~{x} + ~{x}};}
      export function drop(_x:Quote<number>):Quote<number>{return quote{44};}
    `,
    "main.ts": `import {mark,shorten,twice,drop} from "./ops.tmacro" with {type:"macro"};
      import type {Data} from "./model.ts";
      console.log(mark<Data>(shorten("a long source is replaced")),twice(mark<Data>(shorten("moved copies"))),
        drop(mark<Data>(shorten("never demanded"))));`,
    "model.ts": "export interface Data {field:number}",
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(built.stdout.trim().split(/\r?\n/u), [
    "mark",
    "shorten",
    "mark",
    "shorten",
    "mark",
    "shorten",
  ]);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "21 42 44");
});

test("asking a symbol-keyed child for finiteRecord checks its own native remap, not the outer record", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro":
      meta +
      `export function check<T>():Quote<string> {
      const field=getTypeArg<T>().fields.find(f=>f.name===undefined)?.type;
      return quote { ~{field?.finiteRecord ? field.fields.map(f=>f.name).join(",") : "open"} };
    }`,
    "main.ts":
      use +
      `declare const key:unique symbol;
      type Numeric<T>={[P in keyof T as T[P] extends number ? P:never]:T[P]};
      interface Model {age:number;label:string}
      function open<T>() {return check<{[key]:Numeric<T>}>();}
      console.log(check<{[key]:Numeric<Model>}>(), open<Model>());`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "age open");
});

test("a closed host keyword or literal is promoted and checked at its real caller type hole", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro":
      meta +
      `
      export function inner<T>():Quote<number> {
        const w = getTypeArg<T>();
        return quote { (()=>{const x: ~{w} | null = null; void x; return 13;})() };
      }
      export function outer():Quote<number>{
        const a=inner<number>(), b=inner<"selected">();
        return quote{~{a}+~{b}};
      }`,
    "main.ts": 'import {outer} from "./ops.tmacro" with {type:"macro"}; console.log(outer());',
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const expanded = app.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  assert.match(expanded.stdout, /\(number\) \| null/u);
  assert.match(expanded.stdout, /\("selected"\) \| null/u);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "26");
});

test("a closed host-private type cannot become the caller's identically shaped namesake", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro":
      meta +
      `
      interface Hidden {v:number}
      export function inner<T>(): Quote<number> {
        const w=getTypeArg<T>();
        return quote { (()=>{const x: ~{w} | null=null; void x; return 7;})() };
      }
      export function outer():Quote<number> {return inner<Hidden>();}`,
    "main.ts":
      'import {outer} from "./ops.tmacro" with {type:"macro"}; interface Hidden {v:number} console.log(outer());',
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /main\.ts:\d+:\d+/u);
  assert.match(built.stderr, /ops\.tmacro:\d+:\d+/u);
  assert.match(built.stderr, /reify this type splice/u);
});
