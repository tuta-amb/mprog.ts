import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";\n';
function graph(t: TestContext, inner: string, outer: string, main: string) {
  return buildFixture(t, {
    "lib/inner.tmacro": meta + inner,
    "lib/outer.tmacro":
      meta + 'import {child as called} from "./inner.tmacro" with {type:"macro"};\n' + outer,
    "main.ts": 'import {outer} from "./lib/outer.tmacro" with {type:"macro"};\n' + main,
  });
}
function output(app: ReturnType<typeof graph>) {
  const b = app.build();
  assert.equal(b.status, 0, b.stderr);
  const emitted = readFileSync(join(app.root, "dist", "main.js"), "utf8");
  assert.doesNotMatch(emitted, /\.tmacro|\$mprog\$ref\d+\s*\(|mprog\.ts\/meta/u);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

test("a quoted aliased macro call binds to its definition, not a same-named caller local", (t) => {
  const app = graph(
    t,
    "export function child(): Quote<number> { return quote { 41 }; }",
    "export function outer(): Quote<number> { return quote { called() + 1 }; }",
    "const called=()=>-99; const $mprog$ref1=()=>-7; console.log(outer());",
  );
  assert.equal(output(app), "42");
});

test("a discarded generated macro reference neither initializes nor invokes its module", (t) => {
  const app = graph(
    t,
    'throw Error("unreachable module initializer"); export function child(): Quote<number> { throw Error("unreached"); }',
    "export function outer(): Quote<number> { const notUsed=quote{called()}; return quote {40 + 2}; }",
    "console.log(outer());",
  );
  assert.equal(output(app), "42");
});

test("copies of a deferred macro call demand the same module once and invoke in source order", (t) => {
  const app = graph(
    t,
    "let n=0; export function child(): Quote<number> { return quote {~{++n}}; }",
    "export function outer(): Quote<number> { const next=quote {called()}; return quote {~{next} * 10 + ~{next}}; }",
    "console.log(outer(),outer());",
  );
  assert.equal(output(app), "12 34");
});

test("one imported builder can be used immediately and as a deferred quoted application", (t) => {
  const app = graph(
    t,
    "let n=0; export function child(x:Quote<number>): Quote<number> { return quote {~{++n} * 100 + ~{x}}; }",
    "export function outer():Quote<string> { const a=called(quote{2}); return quote {~{a} + ':' + called(4)}; }",
    "console.log(outer());",
  );
  assert.equal(output(app), "102:204");
});

test("a module's own marked builder can be called from its returned application syntax", (t) => {
  const app = graph(
    t,
    "export function child():Quote<number>{return quote{100};}",
    "export function local():Quote<number>{return quote{42};} export function outer():Quote<number>{return quote{local()};}",
    "const local=()=>-99; console.log(outer());",
  );
  assert.equal(output(app), "42");
});

test("an ordinary locally shadowed callable in a quote is not a residual macro", (t) => {
  const app = graph(
    t,
    'throw Error("not demanded"); export function child():Quote<number>{return quote{0};}',
    "export function outer():Quote<number>{return quote{((called:()=>number)=>called())(()=>42)};}",
    "console.log(outer());",
  );
  assert.equal(output(app), "42");
});

test("a wrong generated argument is diagnosed against the marked builder at its authored source", (t) => {
  const app = graph(
    t,
    "export function child(x:Quote<number>):Quote<number>{return x;}",
    'export function outer():Quote<number>{return quote{called("wrong")};}',
    "console.log(outer());",
  );
  const b = app.build();
  assert.notEqual(b.status, 0);
  assert.match(b.stderr, /outer\.tmacro.*(?:TS2345|not assignable)/isu);
});
