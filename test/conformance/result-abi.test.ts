import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileProject } from "../../src/api.ts";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type { Quote } from "mprog.ts/meta";';
const marked = (names: string) =>
  `import { ${names} } from "./result.tmacro" with { type: "macro" };\n`;

test("a pretyped structural subtype keeps its value, not its extra public field", (t) => {
  const app = buildFixture(t, {
    "result.tmacro": `${meta}
      export function row(): Quote<{ score: number }> {
        const rich: Quote<{ score: number; unit: string }> = quote { ({ score: 42, unit: "pts" }) };
        return rich;
      }`,
    "main.ts":
      marked("row") +
      `
      const item = row();
      // @ts-expect-error The implementation's extra field is not part of the public result.
      void item.unit;
      console.log(item.score, Object.hasOwn(item, "unit"));`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "42 true");
});

test("a callable result contextualizes its parameter and a readonly tuple keeps its positions", (t) => {
  const app = buildFixture(t, {
    "result.tmacro": `${meta}
      export function format(): Quote<(score: number) => string> {
        return quote { n => n.toFixed(1) };
      }
      export function pair(): Quote<readonly [number, string]> {
        return quote { [42, "pts"] as const };
      }`,
    "main.ts":
      marked("format, pair") +
      `
      const [n, unit] = pair();
      const f = format();
      // @ts-expect-error A public number parameter must not silently become any.
      if (false) f("bad");
      console.log(f(n), unit.toUpperCase());`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "42.0 PTS");
});

for (const [shape, actual, promised, expression] of [
  ["callback", "(n: number) => number", "(n: number) => string", "(n: number) => n + 1"],
  ["tuple", "readonly [string, number]", "readonly [number, string]", '["pts", 42] as const'],
] as const) {
  test(`an ignored ${shape} result cannot change its declared element or return type`, async () => {
    await assert.rejects(
      compileProject({
        entry: "main.ts",
        files: {
          "result.tmacro": `${meta}
            export function dishonest(): Quote<${promised}> {
              const value: Quote<${actual}> = quote { ${expression} };
              return value as unknown as Quote<${promised}>;
            }`,
          "main.ts": `${marked("dishonest")}dishonest();`,
        },
      }),
      /assignable|TS(?:2322|2345|1360)|result.*contract/iu,
    );
  });
}

test("an ignored result with a suppressed generated error still needs an independent proof", (t) => {
  const app = buildFixture(t, {
    "result.tmacro": `${meta}
      export function dishonest(): Quote<{ score: number }> {
        return quote { ({
          // @ts-ignore
          score: "bad" as number | string
        }) } as unknown as Quote<{ score: number }>;
      }`,
    "main.ts": `${marked("dishonest")}// @ts-ignore\ndishonest();`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /assignable|TS(?:2322|2345|1360)|result.*(?:number|contract)/iu);
});

test("replacing a direct never call preserves narrowing without changing its runtime behavior", (t) => {
  const app = buildFixture(t, {
    "result.tmacro": `${meta}
      export function panic(stop: Quote<() => never>): Quote<never> {
        return quote { ~{stop}() };
      }`,
    "main.ts":
      marked("panic") +
      `
      function die(): never { throw new Error("absent"); }
      function native(s?: string) { if (!s) die(); return s.toUpperCase(); }
      function parenthesized(s?: string) {
        if (!s) (die());
        // @ts-expect-error Native 7.1.2 does not apply statement flow to the wrapped call.
        return s.toUpperCase();
      }
      function generated(s?: string) { if (!s) panic(die); return s.toUpperCase(); }
      console.log(native("abc"), generated("abc"));
      try { generated(); } catch (e) { if (e instanceof Error) console.log(e.message); }`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.stdout.trim().split(/\r?\n/u), ["ABC ABC", "absent"]);
});

test("dropping an assignment does not exempt the surrounding application from final TS checks", (t) => {
  const app = buildFixture(t, {
    "result.tmacro": `${meta}
      export function drop(x: Quote<number>): Quote<number> { return quote { 0 }; }`,
    "main.ts": `${marked("drop")}let score: number; drop(score = 42); console.log(score.toFixed());`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /TS2454/u);
});

test("a result tied to the caller's polymorphic this retains that receiver's type", (t) => {
  const source = `${meta}
    export function same<T>(v: Quote<T>): Quote<T> { return v; }
    export function wrong<T>(): Quote<T> { return quote { 42 } as unknown as Quote<T>; }`;
  const good = buildFixture(t, {
    "result.tmacro": source,
    "main.ts":
      marked("same") +
      `
      class Parent { take() { const checked: this = same<typeof this>(this); return checked; } }
      class Child extends Parent { score = 42; }
      const child = new Child();
      console.log(child.take() === child, child.take().score);`,
  });
  const built = good.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = good.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "true 42");

  const bad = buildFixture(t, {
    "result.tmacro": source,
    "main.ts": `${marked("wrong")}class Parent { score = 42; take() { wrong<typeof this>(); } }`,
  }).build();
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stderr, /assignable|TS(?:2322|2345|1360)|result.*contract/iu);
});

const emptyMacro = `${meta}
  export function empty<T>(): Quote<T[]> { return quote { [] }; }`;

// The virtual consumer resolves the package's genuine public type export using its
// actual manifest and declaration. A copied display name is not a brand identity.
const packageTypes = {
  "node_modules/mprog.ts/package.json": readFileSync(
    new URL("../../package.json", import.meta.url),
    "utf8",
  ),
  "node_modules/mprog.ts/types/meta.d.ts": readFileSync(
    new URL("../../types/meta.d.ts", import.meta.url),
    "utf8",
  ),
};

function withBrandedTypes(body: string) {
  return compileProject({
    entry: "main.ts",
    files: {
      ...packageTypes,
      "result.tmacro": emptyMacro,
      "main.ts": `${marked("empty")}
        import type { Quote as Expr } from "mprog.ts/meta";
        type Hidden = Expr<number>;
        interface Later<T> {
          value: T extends [[unknown]] ? Expr<true> : string;
          next: Later<[T]>;
        }
        interface Merged<T> { item: T; }
        interface Merged<T> { hidden: Expr<string>; }
        ${body}`,
    },
  });
}

test("having a build-only type in scope is not the same as returning it", async () => {
  const built = await withBrandedTypes("export const count = empty<number>().length;");
  const app = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.equal(app.count, 0);
});

test("the finite clean-family proof works with the actual meta module loaded", async () => {
  const built = await withBrandedTypes(`
    declare const key: unique symbol;
    interface Quote<T> { readonly [key]: T }
    interface Nest<T> { value: T; next: Nest<readonly T[]> }
    export const sizes = [empty<Nest<Quote<number>>>().length, empty<unknown>().length];`);
  const app = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.deepEqual(app.sizes, [0, 0]);
});

test("a standard-library member can lead indirectly to an augmented capability", async () => {
  await assert.rejects(
    withBrandedTypes(`
    declare global { interface ArrayIterator<T> { readonly hidden?: Hidden; } }
    empty<number>();`),
    /build.only|macro.only|application.only/iu,
  );
});

test("an ordinary augmentation does not make application arrays unprovable", async () => {
  const built = await withBrandedTypes(`
    declare global { interface ArrayIterator<T> { readonly label?: string; } }
    export const count = empty<number>().length;`);
  assert.ok(built.js["main.js"]);
});

for (const [label, type] of [
  ["alias", "Hidden"],
  ["recursive substitution", "Later<number>"],
  ["mapped properties", "Pick<Hidden, keyof Hidden>"],
  ["a merged declaration", "Merged<number>"],
] as const) {
  test(`an ignored instantiated result rejects a canonical build-only brand via ${label}`, async () => {
    await assert.rejects(
      withBrandedTypes(`empty<${type}>();`),
      /build.only|macro.only|application.only|(?:brand|Quote|result).*(?:public|escap|application)/iu,
    );
  });
}

test("an unrelated nominal Quote, unknown, and an ordinary recursively growing family stay legal", (t) => {
  const app = buildFixture(t, {
    "result.tmacro": emptyMacro,
    "main.ts":
      marked("empty") +
      `
      declare const quote: unique symbol;
      interface Quote<T> { readonly [quote]: T; }
      interface Nest<T> { value: T; next: Nest<readonly T[]>; }
      console.log(empty<Quote<number>>().length, empty<unknown>().length, empty<Nest<number>>().length);`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "0 0 0");
});

test("all instantiated signatures are checked before even a discarded child's module runs", async () => {
  const files = {
    ...packageTypes,
    "result.tmacro": `${meta}
      throw new Error("builder module was initialized");
      export function drop(a: Quote<unknown[]>): Quote<number> { return quote { 0 }; }
      export function empty<T>(): Quote<T[]> { return quote { [] }; }
      export function ignore<T>(a: Quote<T>): Quote<number> { return quote { 0 }; }`,
  };
  for (const expression of ["drop(empty<Hidden>())", "ignore<Hidden>(input)"]) {
    await assert.rejects(
      compileProject({
        entry: "main.ts",
        files: {
          ...files,
          "main.ts": `${marked("drop, empty, ignore")}
        import type { Quote as Expr } from "mprog.ts/meta";
        type Hidden = Expr<number>;
        declare const input: Hidden;
        ${expression};`,
        },
      }),
      /build.only|macro.only|application.only|(?:brand|Quote|result).*(?:public|escap|application)/iu,
    );
  }
});

test("specializing an erased callable cannot export a build-only type", async () => {
  await assert.rejects(
    withBrandedTypes("export type Leak = ReturnType<typeof empty<Hidden>>;"),
    /build.only|application.only/iu,
  );
});
