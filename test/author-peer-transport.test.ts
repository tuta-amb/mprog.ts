import assert from "node:assert/strict";
import { test } from "node:test";
import { SpanMapFeature, SpanMapKind } from "typescript/ast";
import {
  insertionPlan,
  peerKey,
  privateTransform,
  sealAuthorPeer,
  textDigest,
} from "../src/author-peer-transport.ts";
import { transformMacro } from "../src/mapper.ts";

const source =
  'import type {Quote} from "mprog.ts/meta"; 🦊'.replace("🦊", "/*🦊*/\r\n") +
  "export function make(): Quote<number> { return quote { 7 }; }";
const target = { config: "/p/tsconfig.json", file: "/p/a.tmacro", supplement: "/p/a.tmacro.0.ts" };
const edits = [{ at: 0, text: "let $mprog$context1: number;\n" }] as const;

test("only the same signed original, native filename/config and canonical/supplement revisions can be transformed", () => {
  const key = peerKey();
  const base = transformMacro(source);
  const impl = base.supplemental?.[0];
  assert.ok(impl);
  const sealed = sealAuthorPeer(key, target, source, base.text, impl.text, edits);
  const apply = (k: Buffer | undefined, c: string, file: string, input: string) =>
    privateTransform(k, c, file, input, transformMacro);
  const ok = apply(key, target.config, target.file, sealed);
  assert.equal(ok.text, base.text);
  assert.deepEqual(ok.mappings, base.mappings);
  assert.equal(ok.supplemental?.[0].text, edits[0].text + impl.text);

  for (const [k, c, name, input] of [
    [undefined, target.config, target.file, sealed],
    [peerKey(), target.config, target.file, sealed],
    [key, "/p/other.json", target.file, sealed],
    [key, target.config, "/q/a.tmacro", sealed],
    [
      key,
      target.config,
      target.file,
      sealed.replace("return quote", "return /* modified */ quote"),
    ],
    [
      key,
      target.config,
      target.file,
      sealed.slice(0, -10) + (sealed.at(-10) === "a" ? "b" : "a") + sealed.slice(-9),
    ],
    [
      key,
      target.config,
      target.file,
      sealAuthorPeer(key, target, source, "wrong canonical", impl.text, edits),
    ],
    [
      key,
      target.config,
      target.file,
      sealAuthorPeer(key, target, source, base.text, "wrong supplement", edits),
    ],
  ] as const) {
    assert.deepEqual(apply(k, c, name, input), transformMacro(input));
  }
  assert.notEqual(textDigest("\ud800"), textDigest("\ud801"));
  assert.deepEqual(transformMacro(sealed), apply(undefined, target.config, target.file, sealed));
});

test("ordered insertions shift or split only real verbatim intervals in UTF-16; masks and synthesized gaps survive", () => {
  const plan = insertionPlan("🦊abcde\r\n", [
    { at: 2, text: "X" },
    { at: 2, text: "Y" },
    { at: 5, text: "Z" },
  ]);
  assert.equal(plan.text, "🦊XYabcZde\r\n");
  assert.equal(plan.move(2), 4);
  assert.deepEqual(
    plan.mappings([
      [0, 7, 10, 7, SpanMapKind.Verbatim, SpanMapFeature.Hover],
      [7, 2, 23, 1, SpanMapKind.Alias],
    ]),
    [
      [0, 2, 10, 2, SpanMapKind.Verbatim, SpanMapFeature.Hover],
      [4, 3, 12, 3, SpanMapKind.Verbatim, SpanMapFeature.Hover],
      [8, 2, 15, 2, SpanMapKind.Verbatim, SpanMapFeature.Hover],
      [10, 2, 23, 1, SpanMapKind.Alias],
    ],
  );
  assert.throws(
    () => plan.mappings([[0, 7, 4, 1, SpanMapKind.Alias, SpanMapFeature.Hover]]),
    /non-verbatim/u,
  );
  for (const edits of [
    [
      { at: 3, text: "X" },
      { at: 1, text: "Y" },
    ],
    [{ at: -1, text: "X" }],
    [{ at: 7.5, text: "X" }],
    [{ at: 12, text: "X" }],
    [{ at: 2, text: " " }],
    [],
  ]) {
    assert.throws(() => insertionPlan("abcdef", edits), /author-peer/iu);
  }
});
