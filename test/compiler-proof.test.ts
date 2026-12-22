import assert from "node:assert/strict";
import { test } from "node:test";
import { API } from "typescript/sync";
import { unsuppressedText } from "../src/compiler-proof.ts";

test("the private diagnostic view changes only comment markers, keeping native UTF-16 positions", () => {
  const src = [
    "// @ts-nocheck",
    'const astral = "🍊@ts-ignore";',
    "const rx = /@ts-expect-error/u;",
    "const template = `//@ts-nocheck`;",
    "/* @ts-ignore */",
    "const a = 1;",
    "/** @ts-expect-error */",
    "const b = 2;",
  ].join("\r\n");
  using api = new API();
  using doc = api.createSourceFile("probe.ts", src);
  const checked = unsuppressedText(doc.sourceFile);
  assert.equal(checked?.length, src.length);
  assert.equal(
    checked,
    src.replace("// @ts-", "//  ts-").replace("/* @ts-", "/*  ts-").replace("/** @ts-", "/**  ts-"),
  );
});
