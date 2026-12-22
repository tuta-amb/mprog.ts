import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const macros = `import type { Quote } from "mprog.ts/meta";
export function id<T>(x: Quote<T>): Quote<T> {return x;}
export function scoped(x: Quote<number>): Quote<number> {
  return quote {(() => {const tmp = 1; return tmp + ~{x}})()};
}
export function invoke(fn: Quote<() => number>): Quote<number> {return quote {~{fn}()};}
export function callback(fn: Quote<(v:number) => number>): Quote<number> {
  return quote {((run: (v:number)=>number) => run(4))(~{fn})};
}
export function discardContext(fn: Quote<(v:number) => number>): Quote<unknown> {
  return quote {(~{fn} as unknown)};
}
export function newReceiver(x: Quote<number>): Quote<number> {
  return quote {(function(this:{value:number}) {return ~{x};}).call({value:7})};
}
let held: Quote<number> | undefined;
export function stash(x: Quote<number>): Quote<number> {held = x; return quote {0};}
export function recall(): Quote<number> {if (!held) throw Error("nothing saved"); return held;}
`;
const header =
  'import {id, scoped, invoke, callback, discardContext, newReceiver, stash, recall} from "./ops.tmacro" with {type:"macro"};';

test("caller capture preserves hygienic locals, internal receivers, detached values and contextual calls", (t) => {
  const fixture = buildFixture(t, {
    "ops.tmacro": macros,
    "main.ts": `${header}
const tmp = 100;
const obj = {
  value: 23,
  read() {return this?.value ?? -1;},
  tag(_strings: TemplateStringsArray) {return this?.value ?? -1;},
};
function get() {
  function read(key: string): number;
  function read(key: number): number;
  function read(key: number | string) {return typeof key === "string" ? 1 : 2;}
  return read;
}
console.log(JSON.stringify([
  scoped(tmp), callback(v => v + 3),
  invoke(obj.read), id(obj.read)(), id(obj.read)?.(), id(obj.tag)\`\`,
  id([get()("x"),get()(0),get()("x")]),
]));`,
  });
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.deepEqual(JSON.parse(app.stdout), [101, 7, 23, -1, -1, -1, [1, 2, 1]]);
});

test("moving caller this into a different ordinary function is diagnosed at the captured token", (t) => {
  const fixture = buildFixture(t, {
    "ops.tmacro": macros,
    "main.ts": `${header}\nclass C { value=2; read() {return newReceiver(this.value);} }`,
  });
  const result = fixture.build();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main\.ts:2:47:.*owner.*this/i);
});

test("a contextually typed parameter that loses its type is diagnosed at its source", (t) => {
  const fixture = buildFixture(t, {
    "ops.tmacro": macros,
    "main.ts": `${header}\ndiscardContext(x => Number(x));`,
  });
  const result = fixture.build();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main\.ts:2:16:.*context.*x/i);
});

test("saved caller syntax may not bind a same-named local in another function", (t) => {
  const fixture = buildFixture(t, {
    "ops.tmacro": macros,
    "main.ts": `${header}\nfunction first() {const x = 1; return stash(x);}\nfunction second() {const x = 1; return recall();}`,
  });
  const result = fixture.build();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main\.ts:2:45:.*binding.*x/i);
});

test("a saved class-field receiver cannot switch between the constructor and an instance", (t) => {
  const fixture = buildFixture(t, {
    "ops.tmacro": macros,
    "main.ts": `${header}
class C {
  static value = 1;
  value = 2;
  static store = stash(this.value);
  observed = recall();
}
console.log(new C().observed);`,
  });
  const result = fixture.build();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /main\.ts:5:24:.*(?:context|owner).*this/i);
});

test("same-side field receivers are portable across initializers; super cannot switch sides", (t) => {
  const base = `class Base {static get score() {return 11} get score() {return 22}}`;
  const same = buildFixture(t, {
    "ops.tmacro": macros,
    "main.ts": `${header}
${base}
class C extends Base {
  static stored = stash(super.score);
  static restored = recall();
  stored = stash(super.score);
  restored = recall();
}
console.log(C.restored, new C().restored);
console.log(id({v:3, read() {return this.v}}).read());`,
  });
  const built = same.build();
  assert.equal(built.status, 0, built.stderr);
  const app = same.app();
  assert.equal(app.status, 0, app.stderr);
  assert.deepEqual(app.stdout.trim().split(/\r?\n/u), ["11 22", "3"]);
  const changed = buildFixture(t, {
    "ops.tmacro": macros,
    "main.ts": `${header}
${base}
class C extends Base {
  static stored = stash(super.score);
  restored = recall();
}`,
  }).build();
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /main\.ts:4:25:.*owner.*super/i);
});
