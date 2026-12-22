import assert from "node:assert/strict";
import { test } from "node:test";
import { captureExpression, createRuntime } from "../src/runtime.ts";

test("only compiler-created captures render, carrying each surviving UTF-16 occurrence", () => {
  const runtime = createRuntime();
  const source = Object.freeze({ text: 'table["🍊"].name' });
  const value = captureExpression(source);
  assert.throws(() => runtime.render(source), /authentic/);
  const pair = runtime.quote("expr", ['["🍋", ', ", ", "]"], [() => value, () => value]);
  const { text, occurrences } = runtime.renderAnnotated(pair);
  assert.equal(occurrences.length, 2);
  assert.equal(runtime.render(pair), text);
  assert.ok(occurrences[1].start > occurrences[0].end);
  for (const occurrence of occurrences) {
    assert.equal(occurrence.capture, source);
    assert.equal(text.slice(occurrence.start, occurrence.end), source.text);
  }
  assert.deepEqual(runtime.renderAnnotated(runtime.quote("expr", ["42"], [])).occurrences, []);
});

test("a spliced captured method keeps its receiver inside the generated call", () => {
  const runtime = createRuntime();
  const receiver = captureExpression({ text: "obj.method" });
  const call = runtime.quote("expr", ["", "()"], [() => receiver]);
  const run = Function("obj", `return ${runtime.render(call)}`);
  assert.equal(
    run({
      tag: 42,
      method(this: { tag: number }) {
        return this.tag;
      },
    }),
    42,
  );
});
