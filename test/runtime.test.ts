import assert from "node:assert/strict";
import { test } from "node:test";
import { createRuntime, type QuoteMeta } from "../src/runtime.ts";

const expression = (source: string) => Function(`"use strict"; return (${source})`)();
test("primitives splice as data, independent of syntax, names, or precedence", () => {
  const rt = createRuntime();
  for (const value of [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: A literal interpolation marker must splice as data, not executable source.
    'a"\n${danger}',
    "before\u2028after",
    "",
    true,
    null,
    undefined,
    2n,
    -3n,
    -0,
    NaN,
    Infinity,
    -Infinity,
  ]) {
    const generated = rt.render(rt.quote("expr", ["", ""], [() => value]));
    assert.ok(Object.is(value, expression(generated)), generated);
  }
  assert.equal(expression(rt.render(rt.quote("expr", ["", " ** 2"], [() => -3]))), 9);
});
test("splicing both a quote and its result respects precedence", () => {
  const rt = createRuntime();
  const plus = rt.quote("expr", ["1 + 2"], []);
  const times = rt.quote("expr", ["", " * 4"], [() => plus]);
  assert.equal(expression(rt.render(times) + " + 2"), 14);
  assert.equal(expression("10 * " + rt.render(plus)), 30);
});
test("splices only accept authentic fragments in the right syntactic position", () => {
  const rt = createRuntime();
  const stmt = rt.quote("stmt", ["void 0;"], []);
  for (const invalid of [stmt, { source: "doSomething()" }, [], {}, Symbol(), () => 3]) {
    assert.throws(() => rt.quote("expr", ["", ""], [() => invalid]), /expression splice/);
  }
  for (const invalid of ["x()", 123, [rt.quote("expr", ["1"], [])], [stmt, 1]]) {
    assert.throws(() => rt.quote("stmt", ["", ""], [() => invalid], ["stmt"]), /statement splice/);
  }
  assert.throws(() => rt.quote("expr", ["", ""], [() => "number"], ["type"]), /type splice/);
  assert.throws(
    () => rt.quote("expr", ["function ", "() {}"], [() => "foo"], ["ident"]),
    /identifier splice expects a token from freshIdentifier\(\) in mprog\.ts\/meta/,
  );
});
test("statement lists include every fragment in order and support empty lists", () => {
  const rt = createRuntime();
  const push = (n: number) => rt.quote("stmt", ["x.push(", ");"], [() => n]);
  const block = rt.quote(
    "expr",
    ["(() => { const x: number[]=[];", ";return x;})()"],
    [() => [push(1), rt.emptyStatements(), push(2)]],
    ["stmt"],
  );
  assert.deepEqual(expression(rt.render(block).replace(": number[]", "")), [1, 2]);
});
test("reflect type tokens retain lazy recursive metadata but reject forged type splices", () => {
  const rt = createRuntime();
  let reads = 0;
  const tree = {
    name: "Tree",
    kind: "object",
    syntax: "Tree",
    get fields(): { name: string; type: typeof tree }[] {
      reads++;
      return [{ name: "next", type: tree }];
    },
    members: [],
  };
  const typ = rt.type("Tree", tree);
  assert.equal(reads, 0);
  assert.equal(typ.name, "Tree");
  assert.equal(typ.fields[0].type, typ);
  const src = rt.render(rt.quote("expr", ["(x: ", ") => x"], [() => typ.fields[0].type], ["type"]));
  assert.match(src, /x: \(?Tree\)?/);
  assert.throws(() => rt.quote("expr", ["", ""], [() => tree], ["type"]), /type splice/);
});
test("identifiers are validated, preserve identity, avoid collisions, and cannot escape", () => {
  const rt = createRuntime({ reservedNames: ["tmp"] });
  for (const invalid of ["", "bad name", "class", "x.y", "x;throw 1", "1x"]) {
    assert.throws(() => rt.identifier(invalid), /identifier/i);
  }
  const t = rt.identifier("tmp");
  const u = rt.freshIdentifier("tmp");
  const code = rt.quote(
    "expr",
    ["(() => {const ", "= 2, ", "= 5; return ", "*", ";})()"],
    [() => t, () => u, () => t, () => u],
    ["ident", "ident", "expr", "expr"],
  );
  assert.equal(expression(rt.render(code)), 10);
  assert.doesNotMatch(rt.render(code), /const tmp\s*=/);
  assert.throws(() => rt.render(rt.quote("expr", ["", ""], [() => t])), /escaped|unbound/);
});
test("zero-width joiners continue identifiers and take part in collision detection", () => {
  const rt = createRuntime();
  for (const joiner of ["\u200c", "\u200d"]) {
    const name = `left${joiner}right`;
    assert.throws(() => rt.identifier(`${joiner}first`), /identifier/i);
    const generated = rt.identifier(name);
    const code = rt.quote(
      "expr",
      [`(() => { const ${name} = 2, `, ` = 3; return ${name} + `, "; })()"],
      [() => generated, () => generated],
      ["ident", "expr"],
    );
    assert.equal(expression(rt.render(code)), 5);
  }
});

test("resolved binding IDs preserve input and object shorthand keys under shadowing", () => {
  const rt = createRuntime({ reservedNames: ["temp"] });
  const captured = rt.quote("expr", ["temp"], []);
  const chunks = ["(() => { const temp = 1; return [{temp}, ", "]; })()"];
  const decl = chunks[0].indexOf("temp");
  const key = chunks[0].indexOf("temp", decl + 4);
  const meta: QuoteMeta = {
    chunks: [
      [
        { id: "A", name: "temp", start: decl, end: decl + 4, role: "declare" },
        { id: "A", name: "temp", start: key, end: key + 4, role: "ref", key: "object" },
      ],
      [],
    ],
    visible: [["A"]],
  };
  const out = rt.render(rt.quote("expr", chunks, [() => captured], ["expr"], meta));
  assert.deepEqual(Function("temp", "return " + out)(100), [{ temp: 1 }, 100]);
});
test("free binding identity is preserved only inside the original lexical scope", () => {
  const rt = createRuntime();
  let leaked: unknown;
  const a = "(() => {const x=7; return ";
  const pos = a.indexOf("x=");
  const local: QuoteMeta = {
    chunks: [[{ id: "local", name: "x", start: pos, end: pos + 1, role: "declare" }], []],
    visible: [["local"]],
  };
  const inner: QuoteMeta = {
    chunks: [[{ id: "local", name: "x", start: 0, end: 1, role: "ref" }]],
  };
  const outer = rt.quote(
    "expr",
    [a, ";})()"],
    [(scope) => (leaked = rt.quote("expr", ["x"], [], [], inner, scope))],
    ["expr"],
    local,
  );
  assert.equal(expression(rt.render(outer)), 7);
  assert.throws(() => rt.render(leaked), /escaped/);
  assert.throws(() => rt.quote("expr", [a, ";})()"], [() => leaked], ["expr"], local), /escaped/);
});
test("inserting a binder-containing statement fragment twice freshens each copy", () => {
  const rt = createRuntime();
  const src = "const x=1; result.push(x);";
  const a = src.indexOf("x");
  const b = src.lastIndexOf("x");
  const stmt = rt.quote("stmt", [src], [], [], {
    chunks: [
      [
        { id: "x", name: "x", start: a, end: a + 1, role: "declare" },
        { id: "x", name: "x", start: b, end: b + 1, role: "ref" },
      ],
    ],
  });
  const both = rt.quote(
    "expr",
    ["(() => {const result=[];", ";return result;})()"],
    [() => [stmt, stmt]],
    ["stmt"],
  );
  assert.deepEqual(expression(rt.render(both)), [1, 1]);
});
test("global identity conflicts are rejected rather than captured by the caller", () => {
  const rt = createRuntime({ shadowedGlobals: ["Math"] });
  const q = rt.quote("expr", ["Math.PI"], [], [], {
    chunks: [[{ id: "Math", name: "Math", start: 0, end: 4, role: "global" }]],
  });
  assert.throws(() => rt.render(q), /Math.*shadow|shadow.*Math/);
});
test("invalid metadata and template arity fail early; reflection context is per invocation", () => {
  const rt = createRuntime({
    typeArgs: new Map([
      ["T", { syntax: "number", name: "number", kind: "number", fields: [], members: [] }],
    ]),
  });
  assert.equal(rt.getTypeArg("T").name, "number");
  assert.throws(() => createRuntime().getTypeArg("T"), /type argument/);
  assert.throws(() => rt.quote("expr", [], []), /chunk/);
  assert.throws(() => rt.quote("expr", ["", ""], [], ["expr"]), /chunk/);
  assert.throws(
    () =>
      rt.quote("expr", ["x"], [], [], {
        chunks: [[{ id: "x", name: "x", start: 0, end: 12, role: "declare" }]],
      }),
    /span/,
  );
});
test("primitive expression nodes remain valid property-access receivers", () => {
  const rt = createRuntime();
  assert.equal(expression(rt.render(rt.quote("expr", ["", ".toFixed(1)"], [() => 3]))), "3.0");
  assert.equal(expression(rt.render(rt.quote("expr", ["", ".length"], [() => "abc"]))), 3);
});
