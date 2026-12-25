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

test("an implements clause keeps the generated class's native default constructor", (t) => {
  const app = buildFixture(t, {
    "main.ts": `${imported} console.log(Reflect.get(make(),"n"));`,
    "m.tmacro": `${meta} export function make():Quote<object>{
      return quote{new (class implements Readonly<{n:number}>{private brand=0;n=42})()};
    }`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "42");

  // Inheriting an actual constructor is not the same certificate: do not
  // claim an unnameable instance using another class's selected declaration.
  const inherited = buildFixture(t, {
    "main.ts": `${imported} console.log(make());`,
    "m.tmacro": `${meta} export function make():Quote<object>{
      return quote{new (class extends (class{constructor(n:number){}}){private brand=0})(42)};
    }`,
  }).build();
  assert.equal(inherited.status, 1, inherited.stdout);
  assert.match(inherited.stderr, /native construction type/u);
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

const hiddenInstance =
  "new (class{sentinel=trip();constructor(private readonly tag:number){}})(21)";
for (const [label, body, diagnostic] of [
  [
    "at a nested splice",
    `const q:Quote<object>=quote{${hiddenInstance}}; return quote{Object.is(~{q},null)};`,
    /unnameable native class.*original returned quote/u,
  ],
  [
    "under a different public result",
    `const q:Quote<object>=quote{${hiddenInstance}}; return q;`,
    /construction target differs from the authentic public result/u,
  ],
] as const) {
  test(`an unnameable generated instance cannot substitute its construction type ${label}`, (t) => {
    const app = buildFixture(t, {
      "main.ts": `${imported} console.log(make());`,
      "m.tmacro": `${meta} import {trip} from "./trip.tmacro" with {type:"macro"}; export function make():Quote<unknown>{${body}}`,
      "trip.tmacro": `${meta} export function trip():Quote<number>{throw Error("RESIDUAL EXECUTED")}`,
    });
    const built = app.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, diagnostic);
    assert.doesNotMatch(built.stderr, /RESIDUAL EXECUTED/u);
  });
}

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

const nestedProperties = (inner: string, field: string) => `${meta}
  export function make():Quote<unknown> {
    let saved:Quote<number> | undefined;
    function keep(syntax:Quote<number>) {saved=syntax; return syntax;}
    function reuse() {if (!saved) throw Error("missing"); return saved;}
    return quote { new (class {
      outer:number; result:number[];
      constructor(public x:number) {
        this.outer=~{keep(quote{x})};
        const inner=new (class {
          local:number; moved:number;
          constructor(${inner} x:number){
            this.local=x;
            this.moved=${field};
          }
          read(){return x;}
        })(22);
        this.result=[inner.local,inner.moved,inner.read()];
      }
    })(11) };
  }`;

test("an open parameter-property binding cannot silently move beneath another pinned name", (t) => {
  const source = nestedProperties("public", "~{reuse()}");
  const app = buildFixture(t, {
    "main.ts": `${imported} console.log(make());`,
    "m.tmacro": source,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stderr);
  const line = source.split("\n").findIndex((s) => s.includes("~{reuse()}"));
  assert.match(built.stderr, new RegExp(`m\\.tmacro:${line + 1}:\\d+:`, "u"));
  assert.match(built.stderr, /parameter property 'x'.*(shadow|capture|binding)/iu);
});

for (const [label, inner, field, value] of [
  ["an ordinary renameable parameter shadow", "", "~{reuse()}", 11],
  ["the nearest pinned parameter's own spelling", "public", "~{quote{x}}", 22],
] as const) {
  test(`parameter-property capture preserves ${label}`, (t) => {
    const app = buildFixture(t, {
      "main.ts": `${imported} console.log(JSON.stringify(make()));`,
      "m.tmacro": nestedProperties(inner, field),
    });
    const built = app.build();
    assert.equal(built.status, 0, built.stderr);
    const ran = app.app();
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), { x: 11, outer: 11, result: [22, value, 11] });
  });
}
