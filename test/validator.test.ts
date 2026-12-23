import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compileProject } from "../src/compiler.ts";

const defs = readFileSync(new URL("../examples/validator/macros.tmacro", import.meta.url), "utf8");
const header =
  'import { makeValidatorArr as make, plusOne as add } from "./macros.tmacro" with { type: "macro" };\n';
const compile = (ts: string) =>
  compileProject({ entry: "main.ts", files: { "main.ts": header + ts, "macros.tmacro": defs } });
async function load(ts: string) {
  const r = await compile(ts);
  const src = r.js["main.js"];
  assert.doesNotMatch(src, /macros\.tmacro|Reflect\.getTypeArg/);
  return import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
}
test("validator supports instantiated generic interfaces, escaped keys and import aliases", async () => {
  const m = await load(
    `interface Box<T> {value:T; 'odd"key':boolean} export const check=make<Box<number>>(1);`,
  );
  m.check([{ value: 42, 'odd"key': true }]);
  assert.throws(() => m.check([{ value: "no", 'odd"key': true }]), /number in value/);
  assert.throws(() => m.check([{ value: 42 }]), /odd"key/);
});
test("local function with a macro's name stays an ordinary runtime call", async () => {
  const m = await load(
    "export function f(add:(x:number)=>number){ return add(1) }; export const x = add(add(1));",
  );
  assert.equal(
    m.f((n: number) => n + 8),
    9,
  );
  assert.equal(m.x, 3);
});
test("validators refuse field shapes they cannot prove, including index signatures", async () => {
  for (const member of [
    "x?: string",
    'x: "literal"',
    "x:any",
    "x: string | number",
    "x:string; [key:string]:string",
  ]) {
    await assert.rejects(
      compile(`interface Bad { ${member} } const validate=make<Bad>(1);`),
      /unsupported validator field|finite object type/,
    );
  }
});
test("validator lengths reject runtime expressions, unsafe integers, and negative values", async () => {
  await assert.rejects(
    compile("interface T{x:string};declare function f():1;const check=make<T>(f());"),
    /constant/i,
  );
  for (const value of ["-1", "1.5", "4294967296"]) {
    await assert.rejects(
      compile(`interface T{x:string};const check=make<T>(${value});`),
      /array length/,
    );
  }
});
test("empty arrays and unsupported values produce useful runtime diagnostics", async () => {
  const { check } = await load(
    "interface Person{name:string; age:number} export const check=make<Person>(1);",
  );
  assert.throws(() => check(null), /array/);
  assert.throws(() => check([]), /length 1/);
  assert.throws(() => check([null]), /object at index 0/);
  assert.throws(() => check([{ name: "a", age: false }]), /number in age at index 0/);
});

test("the validator's native signature rejects a string length", async () => {
  await assert.rejects(
    compile('interface Person { age: number } const check = make<Person>("1");'),
    /TS2345/,
  );
});
test("generated validator code never captures a caller binding named Array", async () => {
  await assert.rejects(
    compile("interface Person { age: number } const Array = 1; const check = make<Person>(1);"),
    /Global 'Array' is shadowed/,
  );
});
test("a shorthand property cannot make a macro into a runtime value", async () => {
  await assert.rejects(
    compile("export const escaped = { add };"),
    /macro binding must be called directly/i,
  );
});
test("the build narrows an unannotated validator result without hiding other diagnostics", async () => {
  const source = `
    interface Person { name: string }
    const check = make<Person>(1);
    export function first(input: unknown) { check(input); return input[0].name.toUpperCase(); }
  `;
  const built = await load(source);
  assert.equal(built.first([{ name: "Alice" }]), "ALICE");
  await assert.rejects(compile(source + 'const unrelated: number = "no";'), /TS2322/);
});

for (const [form, row] of [
  ["literal-key Record", 'Record<"score" | "age", number>'],
  ["Pick", 'Pick<{score:number; age:number; other:string}, "score" | "age">'],
  ["computed and quoted keys", '{["score"]:number; "age":number}'],
  [
    "closed remapped keys",
    `{[P in "stable" | "other" as P extends "stable" ? "score" : K]: number}`,
  ],
] as const) {
  test(`the actual validator checks both numeric fields expressed with ${form}`, async () => {
    const { check } = await load(
      `type Row<K extends string> = ${row}; export const check = make<Row<"age">>(1);`,
    );
    check([{ score: 7, age: 22 }]);
    assert.throws(() => check([{ score: 7 }]), /number in age at index 0/u);
    assert.throws(() => check([{ score: "no", age: 22 }]), /number in score at index 0/u);
  });
}

test("the validator rejects a sparse array even if its prototype supplies a valid row", async () => {
  const { check } = await load("interface Row { name: string } export const check = make<Row>(2);");
  const rows = [{ name: "first" }, { name: "second" }];
  check(rows);
  // Give this single array its own prototype; never mutate Array.prototype.
  const inherited = Object.create(Array.prototype, { 1: { value: { name: "inherited" } } });
  Object.setPrototypeOf(rows, inherited);
  check(rows); // A non-default prototype does not make an own element a hole.
  assert.equal(Reflect.deleteProperty(rows, "1"), true);
  assert.equal(rows.length, 2);
  assert.equal(Object.hasOwn(rows, 1), false);
  assert.equal(rows[1].name, "inherited");
  assert.throws(() => check(rows), /sparse|index 1|missing.*element/iu);
});

test("the validator accepts the actual finite output keys of a value-filtering mapped type", async () => {
  const { check } = await load(`
    interface Model {score:number; age:number; label:string}
    type Numeric<T> = {[P in keyof T as T[P] extends number ? P : never]:T[P]};
    export const check=make<Numeric<Model>>(1);
  `);
  check([{ score: 8, age: 4 }]);
  assert.throws(() => check([{ score: 8 }]), /number in age at index 0/u);
  assert.throws(() => check([{ score: "bad", age: 4 }]), /number in score at index 0/u);
});
