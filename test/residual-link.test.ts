import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../src/compiler.ts";
import { makeShim } from "../src/compiler-shim.ts";

const alias = "$mprog$ref1";
const helper = 'import type {Quote} from "mprog.ts/meta";\n';
const definitions = {
  "outer.tmacro": helper + "export function outer(): Quote<number> { throw 0; }",
  "nested/inner.tmacro": helper + "export function inner(): Quote<number> { throw 0; }",
};
const target = { file: "nested/inner.tmacro", name: "inner" };
const at = "outer.tmacro:2:42";

function compile(text: string, start: number, name = target.name, preamble = "") {
  let invoked = 0;
  const result = compileProject({
    entry: "main.ts",
    files: {
      ...definitions,
      "main.ts":
        preamble +
        'import {outer} from "./outer.tmacro" with {type:"macro"}; export default outer();',
    },
    prepareModule: (file, source) => ({
      ...makeShim(source),
      invoke: () => {
        throw new Error("annotated hook not used");
      },
      invokeAnnotated: () => {
        if (file === target.file) {
          invoked++;
          return { text: "42", occurrences: [] };
        }
        return {
          text,
          occurrences: [],
          callees: [{ start, end: start + alias.length, target: { ...target, name }, at }],
        };
      },
    }),
  });
  return { result, invoked: () => invoked };
}

test("only a direct native callee from the selected shim may be committed", async () => {
  const text = `/*🍊*/${alias}()`;
  const run = compile(text, text.indexOf(alias));
  const built = await run.result;
  assert.equal(run.invoked(), 1);
  assert.doesNotMatch(built.js["main.js"], /\$mprog|\.tmacro/u);
  const m = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.equal(m.default, 42);
});

test("a matching token range cannot link a locally shadowed function", async () => {
  const text = `((${alias}:()=>number)=>${alias}())(()=>7)`;
  const run = compile(text, text.lastIndexOf(alias));
  await assert.rejects(run.result, /outer\.tmacro:2:42:.*original declaration/u);
  assert.equal(run.invoked(), 0);
});

test("a call-looking string and a type-correct but nonexistent export do not bind", async () => {
  const text = `"${alias}()".length`;
  for (const run of [compile(text, 1), compile(`${alias}()`, 0, "other")]) {
    await assert.rejects(run.result, /outer\.tmacro:2:42:.*original declaration/u);
    assert.equal(run.invoked(), 0);
  }
});

test("residual token offsets are exact UTF-16 ranges, not byte or code point offsets", async () => {
  const text = `/*🍊*/${alias}()`;
  const run = compile(text, Array.from("/*🍊*/").length);
  await assert.rejects(run.result, /outer\.tmacro:2:42: invalid.*macro reference/u);
  assert.equal(run.invoked(), 0);
});

test("using the native shim as a local callback's type does not turn it into the imported macro", async () => {
  const text = `((${alias}:typeof actual)=>${alias}())(()=>7)`;
  const run = compile(
    text,
    text.lastIndexOf(alias),
    "inner",
    'import {inner as actual} from "./nested/inner.tmacro" with {type:"macro"};\n',
  );
  await assert.rejects(run.result, /outer\.tmacro:2:42:.*original declaration/u);
  assert.equal(run.invoked(), 0);
});
