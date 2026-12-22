import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const sources = `import type { Quote } from 'mprog.ts/meta';
console.log('module initialized');
export function memory(n: number, second?: number): Quote<string> {
  console.log('memory entered'); return quote { ~{typeof n} };
}
export function side(): Quote<number> { console.log('side entered'); return quote { 1 }; }
export function drop(v: Quote<string>): Quote<number> { console.log('drop entered'); return quote { 13 }; }`;
const project = (app: string) => ({
  "main.ts": `import { memory, side, drop } from './m.tmacro' with {type:'macro'};\n${app}`,
  "m.tmacro": sources,
});

for (const [name, source] of [
  ["a directly demanded alias", "// @ts-ignore\nconst n: number = 'oops';\nmemory(n);"],
  [
    "a chain of alias initializers",
    "// @ts-expect-error\nconst n: number = 'oops';\nconst a=n, b=a; memory(b);",
  ],
  [
    "an earlier argument ahead of a demanded child",
    "// @ts-ignore\nconst n: number = 'oops';\nmemory(n, side());",
  ],
]) {
  test(`${name} must pass its own declaration check before an affected builder runs`, (t) => {
    const app = buildFixture(t, project(source));
    const result = app.build();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /main\.ts\(3,7\): error TS2322/u);
    assert.doesNotMatch(result.stdout, /module initialized|memory entered|side entered/u);
  });
}

test("a suppressed sibling declarator and discarded data dependencies remain ordinary TS", (t) => {
  const app = buildFixture(
    t,
    project(`// @ts-expect-error unrelated declarator in this list
const unrelated: number = 'oops', good: number = 42;
const next = unrelated;
console.log(memory(false ? next : good), drop(memory(next)));`),
  );
  const result = app.build();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/memory entered/gu)?.length, 1);
  assert.equal(result.stdout.match(/drop entered/gu)?.length, 1);
  const runtime = app.app();
  assert.equal(runtime.status, 0, runtime.stderr);
  assert.equal(runtime.stdout.trim(), "number 13");
});
