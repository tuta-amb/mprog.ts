import { test } from "node:test";
import assert from "node:assert/strict";
import { expand } from "./expand.ts";

const prefix = `
  import { makeValidatorArr as make, plusOne } from "./validator.ts" with { type: "macro" };
  interface Person { name: string; age: number; }
`;

async function run(body: string) {
  const {js} = expand(prefix + body);
  assert.doesNotMatch(js, /validator\.ts|validator\.js|makeValidatorArr/);
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}

test("the generated validator narrows unknown and checks every element", async () => {
  const { check } = await run(`
    export const check = make<Person>(2);
    export function ages(x: unknown) {
      check(x);
      return x.map(person => person.age.toFixed());
    }
  `);
  const good = {name: "Bob", age: 30};
  check([good, good]);
  assert.throws(() => check({}), /not an array/);
  assert.throws(() => check([good]), /bad array length/);
  assert.throws(() => check([good, null]), /object at index 1/);
  assert.throws(() => check([good, {name: "Kim", age: "31"}]), /number in age at index 1/);
  assert.throws(() => check(Array(2)), /object at index 0/);
});

test("nested numeric macros expand from the inside out and respect lexical shadowing", async () => {
  const { check, local } = await run(`
    export const check = make<Person>(plusOne(plusOne(0)));
    export function local(plusOne: (n: number) => number) { return plusOne(1); }
  `);
  assert.equal(local((n: number) => n + 10), 11);
  assert.throws(() => check([]), /expected 2/);
});

test("type arguments are instantiated and strings are emitted as literals", async () => {
  const {check} = await run(`
    interface Box<T> { value: T; 'weird"key': boolean; }
    export const check = make<Box<number>>(1);
  `);
  check([{value: 2, 'weird"key': true}]);
  assert.throws(() => check([{value: "2", 'weird"key': true}]), /number in value/);
  assert.throws(() => check([{value: 2}]), /boolean in weird"key/);
});

test("a literal return type does not authorize erasing a runtime call", () => {
  assert.throws(() => expand(prefix + `
    declare function sideEffect(): 3;
    const check = make<Person>(sideEffect());
  `), /integer literal/);
});

test("the shim rejects incorrect arguments before macro evaluation", () => {
  assert.throws(() => expand(prefix + 'const check = make<Person>("3");'), /2345/);
});

test("reject types the primitive checks cannot validate", () => {
  for (const field of ['name: "Bob"', 'name?: string', 'name: any', '[k:string]: number']) {
    assert.throws(() => expand(prefix + `
      interface Bad { ${field} }
      const check = make<Bad>(1);
    `), /unsupported|finite set/);
  }
});

test("check the generated code again in the caller's scope", () => {
  assert.throws(() => expand(prefix + `
    const Array = 1;
    const check = make<Person>(1);
  `), /isArray/);
});

test("a macro cannot leak into runtime code as a function value", () => {
  assert.throws(() => expand(prefix + "const escape = { plusOne };"), /called directly/);
});
