import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const moduleSource = `import type { Quote } from "mprog.ts/meta";
export function constant(n: number): Quote<number> { return quote { ~{n} }; }`;
const header = 'import { constant } from "./m.tmacro" with { type: "macro" };';

test("computed object method and accessor names run in the object literal's immediate region", (t) => {
  const example = buildFixture(t, {
    "m.tmacro": moduleSource,
    "main.ts": `${header}
      const key = 3;
      const methods = { [constant(key)]() { return "method" } };
      const fields = { get [constant(key + 1)]() { return "get" } };
      console.log(Object.keys(methods)[0], Object.keys(fields)[0]);`,
  });
  const built = example.build();
  assert.equal(built.status, 0, built.stderr);
  const result = example.app();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "3 4");
});

test("a method body across the same boundary is still deferred", (t) => {
  const example = buildFixture(t, {
    "m.tmacro": moduleSource,
    "main.ts": `${header}
      const key = 3;
      const entry = { method() { return constant(key) } };
      entry.method();`,
  });
  const built = example.build();
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /constant|dominat/iu);
});

test("an immediately evaluated class name or heritage may use a dominated const", (t) => {
  const example = buildFixture(t, {
    "m.tmacro": moduleSource,
    "main.ts": `${header}
      const key = 7;
      class Base {} class Alt {}
      class Example extends (constant(key) === 7 ? Base : Alt) {
        [constant(key)]() { return "never called"; }
      }
      console.log(new Example() instanceof Base, Object.hasOwn(Example.prototype, "7"));`,
  });
  const built = example.build();
  assert.equal(built.status, 0, built.stderr);
  const result = example.app();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "true true");
});

test("a class instance initializer stays in its own execution region", (t) => {
  const example = buildFixture(t, {
    "m.tmacro": moduleSource,
    "main.ts": `${header}
const key = 7; class Example { field = constant(key); }`,
  });
  const built = example.build();
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /completed initialization dominates/u);
});

test("a method or accessor decorator reads data during class definition, not on member access", (t) => {
  function source(wrap: (expression: string) => string) {
    return `const key = 7, events: string[] = [];
      function mark(n: number) {
        events.push("evaluate:" + n);
        return (_value: unknown, context: {kind: string}) => { events.push(context.kind + ":" + n); };
      }
      @mark(${wrap("key + 3")})
      class Example {
        @mark(${wrap("key")}) method() { events.push("body"); }
        @mark(${wrap("key + 1")}) get read() { events.push("get"); return 0; }
        @mark(${wrap("key + 2")}) static set write(_: number) { events.push("set"); }
      }
      console.log(events.join(",")); events.length = 0;
      const instance = new Example(); instance.method(); void instance.read; Example.write = 1;
      console.log(events.join(","));`;
  }
  const plain = buildFixture(t, { "main.ts": source((value) => value) });
  const plainBuild = plain.build();
  assert.equal(plainBuild.status, 0, plainBuild.stderr);
  const native = plain.app();
  assert.equal(native.status, 0, native.stderr);
  const [definition, access] = native.stdout.trim().split(/\r?\n/u);
  for (const event of ["method:7", "getter:8", "setter:9", "class:10"]) {
    assert.ok(definition.split(",").includes(event), definition);
  }
  assert.equal(access, "body,get,set");
  const macro = buildFixture(t, {
    "m.tmacro": moduleSource,
    "main.ts": `${header}\n${source((value) => `constant(${value})`)}`,
  });
  const built = macro.build();
  assert.equal(built.status, 0, built.stderr);
  const result = macro.app();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, native.stdout);
});

for (const [label, member] of [
  ["a callback supplied to a decorator", "@mark(() => constant(key)) method() {}"],
  ["a decorated parameter default", "@mark(7) method(n = constant(key)) { return n; }"],
  ["a decorated method body", "@mark(7) method() { return constant(key); }"],
]) {
  test(`${label} does not inherit the decorator expression's execution region`, (t) => {
    const example = buildFixture(t, {
      "m.tmacro": moduleSource + '\nconsole.log("macro initialized");',
      "main.ts": `${header}
        const key = 7;
        function mark(_: unknown) { return (..._args: unknown[]) => {}; }
        class Example { ${member} }`,
    });
    const built = example.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, /completed initialization dominates/u);
    assert.doesNotMatch(built.stdout, /macro initialized/u);
  });
}

test("a decorator cannot read a const declared later in its class's outer region", (t) => {
  const example = buildFixture(t, {
    "m.tmacro": moduleSource + '\nconsole.log("macro initialized");',
    "main.ts": `${header}
      function mark(_: number) { return (..._args: unknown[]) => {}; }
      class Example { @mark(constant(key)) method() {} }
      const key = 7;`,
  });
  const built = example.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /TS2448|TS2454|completed initialization dominates/u);
  assert.doesNotMatch(built.stdout, /macro initialized/u);
});
