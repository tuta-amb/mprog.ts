import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuoteContextMeta } from "../src/quote-context.ts";
import { captureExpression, createRuntime } from "../src/runtime.ts";

function recipe(name: string) {
  return { text: name, origin: { scalar: name } };
}
const context: QuoteContextMeta = {
  at: "child.tmacro:1:1",
  I: { text: "T", slots: [{ name: "T", start: 0, end: 1 }], bindings: [] },
  slots: ["T"],
  observations: [],
};

test("context-only child witnesses survive promotion but saved aliases do not", () => {
  const parent = createRuntime();
  let reads = 0;
  const build = (name: string) => {
    const child = createRuntime({
      typeArgs: {
        T: {
          name,
          syntax: name,
          kind: name,
          fields: [],
          members: [],
          finiteRecord: false,
          reify: () => {
            reads++;
            return recipe(name);
          },
        },
      },
    });
    try {
      const original = child.quote("expr", ["({read(x){return x}})"], [], [], { context });
      return { original, promoted: parent.promote(original) };
    } finally {
      child.close();
    }
  };
  const string = build("string");
  const number = build("number");
  assert.equal(reads, 0, "a promoted context must remain lazy");
  for (const original of [string.original, number.original]) {
    assert.throws(() => parent.renderAnnotated(original), /expired/u);
  }
  const both = parent.quote(
    "expr",
    ['["🦊", ', ", ", ", ", "]"],
    [() => number.promoted, () => string.promoted, () => number.promoted],
  );
  const result = parent.renderAnnotated(both);
  const occurrences = result.contexts ?? [];
  assert.equal(occurrences.length, 3);
  assert.deepEqual(
    occurrences.map((o) => o.slots.map((s) => s.recipe.text)),
    [["number"], ["string"], ["number"]],
  );
  assert.ok(occurrences[0].end <= occurrences[1].start);
  assert.ok(occurrences[1].end <= occurrences[2].start);
  for (const occurrence of occurrences) {
    assert.equal(result.text.slice(occurrence.start, occurrence.end), "({read(x){return x}})");
  }
  assert.equal(reads, 2, "duplicate inserts share a live recipe, but not a range");
  parent.close();
  assert.throws(() => parent.renderAnnotated(both), /expired/u);
});

test("unavailable contextual metadata is demanded only when retained", () => {
  const runtime = createRuntime();
  const q = runtime.quote("expr", ["42"], [], [], {
    context: { ...context, slots: [], unavailable: "private contextual owner" },
  });
  assert.equal(runtime.render(runtime.quote("expr", ["3"], [])), "(3)");
  assert.throws(() => runtime.render(q), /private contextual owner/u);
  runtime.close();
});

test("captured caller syntax does not acquire a fabricated construction context", () => {
  const runtime = createRuntime();
  const captured = captureExpression({ text: "object.method" });
  const result = runtime.renderAnnotated(runtime.quote("expr", ["", "()"], [() => captured]));
  assert.equal(result.contexts, undefined);
  assert.equal(result.occurrences.length, 1);
  runtime.close();
});

test("nested insertion markers follow fresh binders and surviving anchors in UTF-16", () => {
  const rt = createRuntime();
  const raw = "((x: number) => x + 1)";
  const first = raw.indexOf("x");
  const last = raw.lastIndexOf("x");
  const leaf = rt.quote("expr", [raw], [], [], {
    chunks: [
      [
        { start: first, end: first + 1, id: "x", name: "x", role: "declare" },
        { start: last, end: last + 1, id: "x", name: "x", role: "ref" },
      ],
    ],
    context: {
      at: "leaf",
      I: { text: "(x: number) => number", slots: [], bindings: [] },
      slots: [],
      observations: [{ chunk: 0, offset: first, kind: "parameter" }],
    },
  });
  const outer = rt.quote(
    "expr",
    ['["🦊", ', "(1), ", "(2)]"],
    [() => leaf, () => leaf],
    undefined,
    {
      context: {
        at: "outer",
        I: { text: "(string | number)[]", slots: [], bindings: [] },
        slots: [],
        observations: [
          { chunk: 1, offset: 2, kind: "call" },
          { chunk: 2, offset: 2, kind: "call" },
        ],
      },
    },
  );
  const result = rt.renderAnnotated(outer);
  assert.equal(result.contexts?.length, 3);
  const [a, b, root] = result.contexts ?? [];
  assert.equal(root.meta.at, "outer");
  assert.ok(root.start < a.start && a.end < b.start && b.end < root.end);
  const names = [a, b].map((instance) => {
    const { offset, observation } = instance.observed[0];
    assert.equal(observation.kind, "parameter");
    const name = result.text.slice(offset).match(/^x\$macro[0-9]+/u)?.[0];
    assert.ok(name);
    assert.equal(
      result.text.slice(instance.start, instance.end),
      `((${name}: number) => ${name} + 1)`,
    );
    return name;
  });
  assert.notEqual(names[0], names[1]);
  assert.deepEqual(
    root.observed.map((o) => result.text[o.offset]),
    [")", ")"],
  );
  rt.close();
});

test("a copied previously checked quote keeps separate retained context ranges per insertion", () => {
  const rt = createRuntime();
  const meta = { ...context, slots: [] };
  const receipt = new Map([["I:0", { text: "number" }]]);
  const token = captureExpression({
    text: "[]",
    retainedContexts: [
      {
        start: 0,
        end: 2,
        raw: { start: 0, end: 2 },
        whole: { start: 0, end: 2 },
        meta,
        mode: "bare",
        slots: [],
        observed: [],
        receipts: receipt,
      },
    ],
  });
  const result = rt.renderAnnotated(
    rt.quote("expr", ['["🦊", ', ", ", "]"], [() => token, () => token]),
  );
  assert.equal(result.contexts, undefined, "copied caller syntax is not new authored context");
  assert.equal(result.retainedContexts?.length, 2);
  const [first, second] = result.retainedContexts;
  assert.ok(first.whole.end < second.whole.start);
  for (const retained of [first, second]) {
    assert.equal(result.text.slice(retained.whole.start, retained.whole.end), "[]");
    assert.equal(retained.receipts, receipt);
  }
});

test("actual scalar expression holes carry their own native payload proof but syntax holes do not", () => {
  const runtime = createRuntime();
  const data: QuoteContextMeta = {
    at: "data-hole",
    contextTarget: "data",
    I: { text: "11 | 22", slots: [], bindings: [] },
    slots: [],
    observations: [],
  };
  const quote = runtime.quote("expr", ["new class { n = ", "; }"], [() => 11], undefined, {
    holeContexts: [data],
  });
  const result = runtime.renderAnnotated(quote);
  assert.equal(result.contexts?.length, 1);
  const [occurrence] = result.contexts ?? [];
  assert.equal(occurrence.meta, data);
  assert.equal(result.text.slice(occurrence.start, occurrence.end), "11");
  const syntax = runtime.quote("expr", ["42"], []);
  const retained = runtime.quote("expr", ["", ""], [() => syntax], undefined, {
    holeContexts: [{ ...data, unavailable: "hypothetical scalar proof" }],
  });
  assert.equal(runtime.render(retained), "((42))");
  const dormant = runtime.quote("expr", ["", ""], [() => 11], undefined, {
    holeContexts: [{ ...data, unavailable: "unavailable scalar type" }],
  });
  assert.equal(runtime.render(runtime.quote("expr", ["0"], [])), "(0)");
  assert.throws(() => runtime.render(dormant), /unavailable scalar type/u);
  const missing = runtime.quote("expr", ["", ""], [() => 11], undefined, {
    holeContexts: [null],
  });
  assert.throws(() => runtime.render(missing), /native scalar splice payload/u);

  const nested = runtime.renderAnnotated(
    runtime.quote("expr", ["", ""], [() => 11], undefined, {
      context: {
        at: "outer",
        I: { text: "number", slots: [], bindings: [] },
        slots: [],
        observations: [],
      },
      holeContexts: [data],
    }),
  );
  const [hole, whole] = nested.contexts ?? [];
  assert.ok(hole.start > whole.start && hole.end < whole.end);
  assert.equal(nested.text.slice(hole.start, hole.end), "11");
  const stmt = runtime.quote("stmt", ["const n=", ";"], [() => 11], ["expr"], {
    holeContexts: [data],
  });
  const inStatement = runtime.renderAnnotated(stmt);
  assert.equal(inStatement.contexts?.length, 1);
});

test("genuine inline caller callable witnesses attach to each exact captured value without inventing author context", () => {
  const rt = createRuntime();
  const text = "() => { /*🦊*/ }";
  const recipe = { text: "() => void", origin: { slot: 0, path: [] } };
  const captured = Object.freeze({ text, inlineCallable: { at: "caller:1:1", recipe } });
  const token = captureExpression(captured);
  const result = rt.renderAnnotated(
    rt.quote("expr", ["[", ",", "]"], [() => token, () => token], undefined, {
      context: {
        at: "author",
        I: { text: "(() => void)[]", slots: [], bindings: [] },
        slots: [],
        observations: [],
      },
    }),
  );
  assert.equal(result.contexts?.length, 3);
  const [first, second, outer] = result.contexts ?? [];
  assert.ok(outer.start < first.start && first.end < second.start && second.end < outer.end);
  for (const [i, c] of [first, second].entries()) {
    assert.equal(c.meta.contextTarget, "capture");
    assert.equal(c.meta.C, undefined);
    assert.equal(c.slots[0].recipe, recipe);
    assert.equal(result.text.slice(c.start, c.end), text);
    assert.equal(result.occurrences[i].capture, captured);
    assert.equal(result.occurrences[i].start, c.start);
    assert.equal(result.occurrences[i].end, c.end);
  }
  const bare = rt.renderAnnotated(captureExpression({ text: "obj.method" }));
  assert.equal(bare.contexts, undefined);
  assert.equal(bare.text, "(obj.method)");
  rt.close();
});

test("context type holes borrow the actual tokens once, keeping ordinal, order and frame lifetime", () => {
  const parent = createRuntime();
  const child = createRuntime();
  const reads: string[] = [];
  const order: string[] = [];
  const token = (name: string) =>
    child.type(name, {
      syntax: "same display",
      name: "same display",
      reify() {
        reads.push(name);
        return recipe(name);
      },
    });
  const a = token("number");
  const b = token("string");
  const original = child.quote(
    "expr",
    ["[", " as ", ",0 as ", "]"],
    [
      () => {
        order.push("value");
        return 0;
      },
      () => {
        order.push("first");
        return a;
      },
      () => {
        order.push("second");
        return b;
      },
    ],
    ["expr", "type", "type"],
    { context: { at: "holes", slots: [], typeSlots: [1, 2], observations: [] } },
  );
  assert.deepEqual(order, ["value", "first", "second"]);
  const promoted = parent.promote(original);
  child.close();
  assert.deepEqual(reads, [], "construction and promotion must not demand reification");
  assert.throws(() => parent.renderAnnotated(original), /expired/u);
  const both = parent.quote("expr", ["[", ",", "]"], [() => promoted, () => promoted]);
  const rendered = parent.renderAnnotated(both);
  assert.deepEqual(
    reads,
    ["number", "string"],
    "one read per live token, including inline splices",
  );
  const slots = [
    [1, "number"],
    [2, "string"],
  ];
  assert.deepEqual(
    rendered.contexts?.map((c) => c.slots.map((s) => [s.name, s.recipe.text])),
    [slots, slots],
  );
  assert.deepEqual(order, ["value", "first", "second"], "duplicating syntax cannot replay thunks");
  parent.close();
  assert.throws(() => parent.renderAnnotated(both), /expired/u);
});

test("invalid contextual type-hole claims are rejected before unrelated thunk effects", () => {
  const runtime = createRuntime();
  const first = () => {
    throw new Error("unrelated thunk ran");
  };
  for (const typeSlots of [[0], [1, 1], [2], [-1], [1.5]]) {
    assert.throws(
      () =>
        runtime.quote("expr", ["", "", ""], [first, () => "not a token"], ["expr", "type"], {
          context: { at: "invalid", slots: [], typeSlots, observations: [] },
        }),
      /construction-context type hole/u,
    );
  }
  assert.throws(
    () =>
      runtime.quote("expr", ["", ""], [() => ({ syntax: "number" })], ["type"], {
        context: { at: "forged", slots: [], typeSlots: [0], observations: [] },
      }),
    /reflected type token/u,
  );
});
