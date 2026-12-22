import assert from "node:assert/strict";
import { test } from "node:test";
import { createMacroRegistry } from "../src/macro-module.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";\n';
function graph(
  body: string,
  dep = 'export function value():Quote<number>{throw Error("residual evaluated on host")}',
) {
  return createMacroRegistry(
    new Map([
      ["nested/actual.tmacro", meta + dep],
      [
        "ops.tmacro",
        `${meta}import {value as named} from "./nested/actual.tmacro" with {type:"macro"};\n${body}`,
      ],
    ]),
  );
}
test("only surviving native direct callees carry their original target, UTF-16 location and hygienic token range", () => {
  using g = graph(
    "export function outer():Quote<number>{const x=quote{/*🍊*/named()};return quote{~{x}+~{x}}}",
  );
  const m = g.prepare("ops.tmacro");
  const r = m.invokeAnnotated(
    "outer",
    [],
    {},
    { file: "main.ts", offset: 0, reservedNames: new Set(["$mprog$ref1"]) },
  );
  assert.equal(r.callees?.length, 2);
  assert.deepEqual(
    r.callees?.map((v) => [r.text.slice(v.start, v.end), v.target, v.at]),
    [
      ["$mprog$ref2", { file: "nested/actual.tmacro", name: "value" }, "ops.tmacro:3:59"],
      ["$mprog$ref3", { file: "nested/actual.tmacro", name: "value" }, "ops.tmacro:3:59"],
    ],
  );
  assert.equal(r.text.includes("named"), false);
});
test("ordinary generated names and quoted functions cannot manufacture residual metadata", () => {
  using g = graph(
    "export function outer():Quote<number>{return quote{(($mprog$ref1:()=>number)=>$mprog$ref1())(()=>7)}}",
  );
  assert.equal(g.prepare("ops.tmacro").invokeAnnotated("outer", [], {}).callees, undefined);
});
test("a generated call and an immediate host call retain their genuinely different native signatures", () => {
  using g = graph(
    "export function outer():Quote<number>{const now=named(quote{3});return quote{~{now}+named(4)}}",
    "export function value(n:Quote<number>):Quote<number>{return quote{~{n}*2}}",
  );
  const r = g.prepare("ops.tmacro").invokeAnnotated("outer", [], {});
  assert.equal(r.callees?.length, 1);
  assert.match(r.text, /3/u);
  assert.match(r.text, /\*2/u);
});
