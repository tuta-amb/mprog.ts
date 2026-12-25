import assert from "node:assert/strict";
import { test } from "node:test";
import type { RenderedExpression } from "../src/capture-types.ts";
import { renderQuoteContexts } from "../src/context-render.ts";
import type { QuoteContextMeta } from "../src/quote-context.ts";

const closed = (at: string, C: string, I: string): QuoteContextMeta => ({
  at,
  C: { text: C, slots: [], bindings: [] },
  I: { text: I, slots: [], bindings: [] },
  slots: [],
  observations: [],
});

test("candidate rendering preserves nested raw ranges, distinct observations and exact captures", () => {
  const text = '(["🦊", (helper(x)), (helper(x))])';
  const start = text.indexOf("helper");
  const second = text.lastIndexOf("helper");
  const capture = Object.freeze({ text: "x" });
  const outer = closed("outer", "unknown[]", "unknown[]");
  const inner = closed("inner", "number", "number");
  const result: RenderedExpression = {
    text,
    occurrences: [start, second].map((at) => ({
      start: at + 7,
      end: at + 8,
      capture,
    })),
    callees: [start, second].map((at) => ({
      start: at,
      end: at + 6,
      at: "macro call",
      target: { file: "ops.tmacro", name: "helper" },
    })),
    contexts: [
      ...[start, second].map((at) => ({
        start: at,
        end: at + 9,
        meta: inner,
        slots: [],
        observed: [{ offset: at + 8, observation: { chunk: 0, offset: 8, kind: "call" as const } }],
      })),
      { start: 1, end: text.length - 1, meta: outer, slots: [], observed: [] },
    ],
  };
  const rendered = renderQuoteContexts(result, ["construction", "inferred", "bare"]);
  assert.equal(rendered.boundaries.length, 3);
  for (const [i, b] of rendered.boundaries.entries()) {
    if (i < 2) {
      assert.equal(rendered.text.slice(b.raw.start, b.raw.end), "helper(x)");
      assert.equal(rendered.text[b.observed[0].offset], ")");
      assert.ok(b.I);
      assert.equal(rendered.text.slice(b.I.start, b.I.end), "number");
      assert.equal(rendered.text.slice(b.whole.start, b.whole.start + 2), "((");
    }
  }
  assert.equal(
    rendered.boundaries[0].C &&
      rendered.text.slice(rendered.boundaries[0].C.start, rendered.boundaries[0].C.end),
    "number",
  );
  assert.equal(rendered.boundaries[1].C, undefined);
  assert.equal(rendered.boundaries[2].I, undefined);
  for (const o of rendered.occurrences) {
    assert.equal(o.capture, capture);
    assert.equal(rendered.text.slice(o.start, o.end), "x");
  }
  for (const o of rendered.callees ?? []) {
    assert.equal(rendered.text.slice(o.start, o.end), "helper");
  }
  assert.equal(rendered.text.slice(0, 1), "(");
  assert.equal(rendered.text.slice(-1), ")");
});

test("inserted slot type recipes preserve native origin and copied binding ranges", () => {
  const capture = { text: "Model" };
  const meta: QuoteContextMeta = {
    at: "row",
    I: { text: "{value:T}", bindings: [], slots: [{ start: 7, end: 8, name: "T" }] },
    slots: ["T"],
    observations: [],
  };
  const result: RenderedExpression = {
    text: "(({value:1}))",
    occurrences: [],
    contexts: [
      {
        start: 1,
        end: 12,
        meta,
        slots: [
          {
            name: "T",
            recipe: { text: "Model", origin: { slot: 0, path: [] }, copy: { offset: 0, capture } },
          },
        ],
        observed: [],
      },
    ],
  };
  const rendered = renderQuoteContexts(result, ["inferred"]);
  assert.equal(rendered.occurrences.length, 1);
  assert.equal(rendered.occurrences[0].capture, capture);
  assert.equal(
    rendered.text.slice(rendered.occurrences[0].start, rendered.occurrences[0].end),
    "Model",
  );
  assert.equal(rendered.types?.length, 1);
  assert.equal(rendered.text.slice(rendered.types[0].start, rendered.types[0].end), "Model");
  assert.deepEqual(rendered.types[0].origin, { slot: 0, path: [] });
});

test("crossed or duplicated private ranges cannot be emitted", () => {
  const meta = closed("q", "number", "number");
  const occurrence = (start: number, end: number) => ({
    start,
    end,
    meta,
    slots: [],
    observed: [],
  });
  for (const contexts of [
    [occurrence(1, 4), occurrence(3, 6)],
    [occurrence(1, 4), occurrence(1, 4)],
  ]) {
    assert.throws(
      () => renderQuoteContexts({ text: "(12345)", occurrences: [], contexts }, ["bare", "bare"]),
      /range|overlap/u,
    );
  }
});

test("a captured operand touching both wrapper boundaries keeps only its original bytes", () => {
  const capture = { text: "x" };
  const meta = closed("q", "number", "number");
  const result = renderQuoteContexts(
    {
      text: "((x))",
      occurrences: [{ start: 2, end: 3, capture }],
      contexts: [{ start: 2, end: 3, meta, slots: [], observed: [] }],
    },
    ["construction"],
  );
  const copied = result.occurrences[0];
  assert.equal(result.text.slice(copied.start, copied.end), capture.text);
  const boundary = result.boundaries[0];
  assert.equal(copied.start, boundary.raw.start);
  assert.equal(copied.end, boundary.raw.end);
});

test("prechecked captured contexts are shifted but never wrapped as new authored instances", () => {
  const capture = { text: "x" };
  const authored = closed("outer", "number", "number");
  const retained = renderQuoteContexts(
    {
      text: "(x)",
      occurrences: [{ start: 1, end: 2, capture }],
      contexts: [
        { start: 1, end: 2, meta: closed("older", "number", "number"), slots: [], observed: [] },
      ],
    },
    ["inferred"],
  ).boundaries[0];
  const receipt = new Map([["I:0", capture]]);
  const older = { ...retained, receipts: receipt };
  const incoming = renderQuoteContexts(
    {
      text: "(x)",
      occurrences: [],
      contexts: [{ start: 1, end: 2, meta: authored, slots: [], observed: [] }],
      retainedContexts: [
        {
          ...older,
          start: 1,
          end: 2,
          raw: { start: 1, end: 2 },
          whole: { start: 1, end: 2 },
          I: undefined,
          mode: "bare",
        },
      ],
    },
    ["construction"],
  );
  assert.equal(incoming.boundaries.length, 1);
  assert.equal(incoming.retainedContexts?.length, 1);
  const copied = incoming.retainedContexts[0];
  assert.equal(copied.receipts, receipt);
  assert.equal(copied.meta.at, "older");
  assert.equal(copied.mode, "bare");
  assert.equal(incoming.text.slice(copied.raw.start, copied.raw.end), "x");
  assert.equal(incoming.text.slice(copied.whole.start, copied.whole.end), "x");
});
