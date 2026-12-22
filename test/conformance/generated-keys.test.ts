import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const imported = 'import {make} from "./m.tmacro" with {type:"macro"};';
const meta = 'import type {Quote} from "mprog.ts/meta";';

test("a renamed shorthand __proto__ stays an own data property, not a prototype setter", (t) => {
  // The native scanner decodes escaped spellings, so the check is about a key, not raw bytes.
  const binding = String.raw`__pr\u006fto__`;
  const app = buildFixture(t, {
    "main.ts": `import {make, setter, destructure} from "./m.tmacro" with {type:"macro"};
      const __proto__ = { marker: 42 };
      const observe = (o: object) => [Object.hasOwn(o, "__proto__"),
        Object.getPrototypeOf(o) === Object.prototype, Reflect.get(o,"marker") ?? null,
        Reflect.get(o,"__proto__")?.marker ?? null];
      console.log(JSON.stringify([observe({__proto__}), observe(make()), observe(setter()), destructure()]));`,
    "m.tmacro": `${meta}
      export function make():Quote<object> {
        return quote { (()=>{const ${binding} = {marker:42}; return {${binding}};})() };
      }
      export function setter():Quote<object> { return quote { ({__proto__: {marker:9}}) }; }
      export function destructure():Quote<number> {
        return quote { (()=>{ const { __proto__ } = { ["__proto__"]: 7 }; return __proto__; })() };
      }`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), [
    [true, true, null, 42],
    [true, true, null, 42],
    [false, false, 9, 9],
    7,
  ]);
});

test("native parameter properties keep their external keys and constructor-local reads", (t) => {
  const ctor = `new (class {
    total: number;
    constructor(public readonly x: number, private bonus = x + 1) {
      const saved = x;
      this.total = saved + this.bonus;
    }
  })(20)`;
  const app = buildFixture(t, {
    "main.ts": `${imported}
      const observe = (o: object) => [Object.keys(o), Reflect.get(o,"x"), Reflect.get(o,"total")];
      console.log(JSON.stringify([observe(${ctor}), observe(make())]));`,
    "m.tmacro": `${meta} export function make():Quote<object> { return quote { ${ctor} }; }`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  const [native, generated] = JSON.parse(ran.stdout);
  assert.equal(native[1], 20);
  assert.equal(native[2], 41);
  assert.deepEqual(generated, native);
});

test("a fixed parameter-property key must not capture a generated free global", (t) => {
  const app = buildFixture(t, {
    "main.ts": `${imported} console.log(make());`,
    "m.tmacro": `${meta} export function make():Quote<object> {
      const real = quote { Math.abs(-42) };
      return quote { new (class {
        n: number;
        constructor(public Math: {abs(n: number): number}) { this.n = ~{real}; }
      })({abs: () => 9}) };
    }`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /Global 'Math'.*parameter property/);
});

test("a fixed parameter-property key must not capture a caller operand", (t) => {
  const app = buildFixture(t, {
    "main.ts": `${imported} const x = 42; console.log(make(x));`,
    "m.tmacro": `${meta} export function make(a:Quote<number>):Quote<object> {
      return quote { new (class {
        out: number;
        constructor(public x: number) { this.out = ~{a}; }
      })(7) };
    }`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /binding 'x'|capture.*x/i);
});
