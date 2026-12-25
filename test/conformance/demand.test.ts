import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const operators = `import type { Quote } from "mprog.ts/meta";
  export function drop<T>(value: Quote<T>): Quote<number> { return quote { 0 }; }
  export function both(value: Quote<number>): Quote<number> { return quote { ~{value} + ~{value} }; }
  export function once(value: Quote<number>): Quote<number> {
    return quote { ((v: number) => v + v)(~{value}) };
  }
  export function id<T>(value: Quote<T>): Quote<T> { return value; }
  export function strict<T>(value: T): Quote<number> { return quote { ~{Number(Boolean(value))} }; }
  export function add(a: number, b: number): Quote<number> { console.log("add"); return quote { ~{a + b} }; }
  export function read(value: { n: number }): Quote<number> { return quote { ~{value.n} }; }`;
const ticks = `import type { Quote } from "mprog.ts/meta";
  console.log("init"); let n = 0;
  export function tick(): Quote<number> { console.log("tick"); return quote { ~{++n} }; }`;
const trap = `import type { Quote } from "mprog.ts/meta";
  throw Error("discarded module was initialized");
  export function danger(): Quote<number> { throw Error("discarded builder was called"); }`;
const header =
  'import { drop,both,once,id,strict,add,read } from "./op.tmacro" with {type:"macro"};';
const files = (app: string) => ({
  "op.tmacro": operators,
  "ticks.tmacro": ticks,
  "trap.tmacro": trap,
  "main.ts": `${header}
  import { tick } from "./ticks.tmacro" with {type:"macro"};
  import { danger } from "./trap.tmacro" with {type:"macro"};
  ${app}`,
});

test("discarded syntax and unchosen data branches never initialize a macro module", (t) => {
  const project = buildFixture(t, files("console.log(drop(danger()), strict(false && danger()));"));
  const build = project.build();
  assert.equal(build.status, 0, build.stderr);
  const app = project.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "0 0");
});

test("surviving copies and strict children run individually in demand order", (t) => {
  const project = buildFixture(t, files("console.log(both(tick()), add(tick(),tick()), tick());"));
  const build = project.build();
  assert.equal(build.status, 0, build.stderr);
  assert.deepEqual(
    build.stdout
      .trim()
      .split(/\r?\n/u)
      .filter((x) => x === "init" || x === "tick" || x === "add"),
    ["init", "tick", "tick", "tick", "tick", "add", "tick"],
  );
  const app = project.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "3 7 5");
});

test("named generic data results preserve their public type while native proof is checked", (t) => {
  const project = buildFixture(
    t,
    files(`type Shape = {n: number};
    console.log(read(id<Shape>({n: 7})), read(id({n: 8, extra: true})));`),
  );
  const build = project.build();
  assert.equal(build.status, 0, build.stderr);
  const app = project.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "7 8");
  const expanded = project.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  assert.doesNotMatch(expanded.stdout, /\bfunction\s*</u);
});

test("lookalike generic identity calls never become constant data", (t) => {
  const project = buildFixture(
    t,
    files(`type Shape = {n: number};
    read(id<Shape>({n: 7}));
    read((function <T extends (Shape)>(value: T): (Shape) { return value; })({n: 8}));`),
  );
  const build = project.build();
  assert.equal(build.status, 1, build.stdout);
  assert.match(build.stderr, /compile-time constant/iu);
});

test("spread of an application value is rejected before invoking any operand", (t) => {
  const project = buildFixture(t, files("console.log(add(tick(), ...([2] as const)));"));
  const build = project.build();
  assert.equal(build.status, 1, build.stdout);
  assert.match(build.stderr, /spread/iu);
  assert.doesNotMatch(build.stdout, /tick|init|add/u);
});

test("public syntax results remain values under typeof and as callees; untouched typeof is native", (t) => {
  const project = buildFixture(
    t,
    files(`
    declare const absent: number;
    try { console.log(typeof (id(absent) as number)); } catch (e) { console.log(e instanceof ReferenceError); }
    console.log(typeof absent);
    const obj = { m(this: unknown) { return this === undefined; } };
    console.log(id(obj.m)(), id(obj.m)?.());`),
  );
  const build = project.build();
  assert.equal(build.status, 0, build.stderr);
  const app = project.app();
  assert.equal(app.status, 0, app.stderr);
  assert.deepEqual(app.stdout.trim().split(/\r?\n/u), ["true", "undefined", "true true"]);
});

test("a strict child cannot supply an unchecked structural result", (t) => {
  const observed = operators.replace(
    "return quote { ~{value.n} };",
    'console.log("read entered"); return quote { ~{value.n} };',
  );
  assert.match(observed, /read entered/u);
  const project = buildFixture(t, {
    ...files(`import { wrong } from "./bad.tmacro" with {type:"macro"};
      type Shape = {n: number};
      read(wrong<Shape>());`),
    "op.tmacro": observed,
    "bad.tmacro": `import type { Quote } from "mprog.ts/meta";
      export function wrong<T>(): Quote<T> { return quote { ({other: 3}) } as unknown as Quote<T>; }`,
  });
  const build = project.build();
  assert.equal(build.status, 1, build.stdout);
  assert.match(
    build.stderr,
    /^mprog: main\.ts:6:12: wrong: bad\.tmacro:2:53:.*error TS(?:2345|2741|2769):/u,
  );
  assert.match(
    build.stderr,
    /Property 'n' is missing in type .*other: number.*required in type 'Shape'/u,
  );
  assert.doesNotMatch(build.stderr, /\.staged-project/u);
  assert.doesNotMatch(build.stdout, /read entered/u);
});

test("invalid operands remain native errors even if a syntax formal would discard them", (t) => {
  const project = buildFixture(t, files('drop(add("bad", tick()));'));
  const build = project.build();
  assert.equal(build.status, 1, build.stdout);
  assert.match(build.stderr, /TS2345/u);
  assert.doesNotMatch(build.stdout, /init|tick|add/u);
});

test("strict demand observes the declared result type, directly and through a primitive alias", (t) => {
  const project = buildFixture(t, {
    "op.tmacro": `import { getTypeArg, type Quote } from "mprog.ts/meta";
      export function wide(): Quote<string> { return quote { "x" }; }
      export function observed<const T extends string>(value:T): Quote<string> {
        const type = getTypeArg<T>();
        return quote { ~{type.kind} };
      }`,
    "main.ts": `import {wide, observed} from "./op.tmacro" with {type:"macro"};
      const alias = wide();
      console.log(observed(wide()), observed(alias));`,
  });
  const build = project.build();
  assert.equal(build.status, 0, build.stderr);
  const app = project.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "string string");
});

test("dropping, duplicating and binding syntax control application effects, not build effects", (t) => {
  const project = buildFixture(
    t,
    files(`
    let count = 0;
    function next() { console.log("app read"); return ++count; }
    console.log([drop(next()), count, both(next()), count, once(next()), count].join(","));
  `),
  );
  const build = project.build();
  assert.equal(build.status, 0, build.stderr);
  assert.doesNotMatch(build.stdout, /app read/u);
  const app = project.app();
  assert.equal(app.status, 0, app.stderr);
  assert.deepEqual(app.stdout.trim().split(/\r?\n/u), [
    "app read",
    "app read",
    "app read",
    "0,0,3,2,6,3",
  ]);
});

test("native type instantiation is transparent to a public callee, tag and typeof boundary", (t) => {
  const project = buildFixture(
    t,
    files(`
    const obj = {
      method<T>(this: unknown, ..._args: unknown[]) { return this === undefined ? "value" : "method"; },
    };
    declare const absent: <T>() => T;
    console.log((id(obj.method)<number>)(), (id(obj.method)<number>)?.(),
      (id(obj.method)<number>)\`tag\`, (id(obj).method<number>)());
    try { console.log(typeof (id(absent)<number>)); } catch (e) { console.log(e instanceof ReferenceError); }
  `),
  );
  const build = project.build();
  assert.equal(build.status, 0, build.stderr);
  const app = project.app();
  assert.equal(app.status, 0, app.stderr);
  assert.deepEqual(app.stdout.trim().split(/\r?\n/u), ["value value value method", "true"]);
});
