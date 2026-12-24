import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { decode } from "@jridgewell/sourcemap-codec";
import { openConfiguredProject } from "../src/configured-native.ts";
import { composeSourceMaps, type NativeProducts } from "../src/source-map-composition.ts";
import type { MapProvenance } from "../src/source-map-provenance.ts";
import { config, diskProject } from "./support/configured-project.ts";

const root = "https://sources.example.invalid/authored/";
const route = "https://maps.example.invalid/routing/";
const originalText =
  'export type Tag = import("../donor/give.mjs").Tag;\nexport const symbol = 1;\n';
const expandedText = "export const symbol = 1;\n";
const donorText = "export type Tag = 42;\n// 🦊\r\nexport const symbol = 1;\n";
function fixture(t: TestContext, opts = {}) {
  const f = diskProject(t);
  const receiver = f.write("src/recipient/deep.mts", originalText);
  const donor = f.write("src/donor/give.mts", donorText);
  f.write(
    "tsconfig.json",
    config(["src/recipient/deep.mts"], {
      sourceRoot: root,
      mapRoot: route,
      sourceMap: true,
      declarationMap: true,
      ...opts,
    }),
  );
  const session = openConfiguredProject(f.cfg, []);
  const a = session.base.program.getSourceFile(receiver)?.fileName;
  const b = session.base.program.getSourceFile(donor)?.fileName;
  assert.ok(a && b);
  const final = session.open([[a, expandedText]], "application");
  t.after(() => {
    final.dispose();
    session[Symbol.dispose]();
  });
  const app = session.select(final);
  assert.equal(app.program.getSourceFile(b), undefined);
  const products: NativeProducts = app.program.emitToString().outputFiles;
  const expanded = new Map([
    [a, expandedText],
    [b, donorText],
  ]);
  const proof: MapProvenance = [[a, [[expandedText.length, b, donorText.indexOf(expandedText)]]]];
  const compose = (outputs: NativeProducts = products) =>
    composeSourceMaps(session.base, app, new Set(expanded.keys()), expanded, proof, outputs);
  return { a, b, products, compose, session };
}

test("native hosted declaration and JS points use only the pruned donor's proved routed address", (t) => {
  const { compose, products, a, b, session } = fixture(t);
  // Both selected native queries are valid and yield the authentic owner.
  for (const [kind, ext] of [
    ["getJavaScriptEmit", ".mjs"],
    ["getDeclarationEmit", ".d.mts"],
  ] as const) {
    const proof = session.base.program[kind]([b]);
    const witness = [...proof.outputFiles].find(([path]) => path.endsWith(ext + ".map"));
    assert.ok(witness);
    assert.equal(witness[1].sourceFileName, b);
    const data = JSON.parse(witness[1].text);
    assert.deepEqual(data.sources, ["donor/give.mts"]);
  }
  const result = compose();
  assert.deepEqual([...result.keys()], [...products.keys()]);
  for (const [path, out] of products) {
    assert.equal(out.sourceFileName, a);
    if (path.endsWith(".map")) {
      const map = JSON.parse(result.get(path) ?? "");
      assert.ok(map.sources.includes("donor/give.mts"));
      const i = map.sources.indexOf("donor/give.mts");
      assert.ok(
        decode(map.mappings)
          .flat()
          .some((s) => s[1] === i && s[2] === 2 && s[3] === 13),
      );
    }
  }
});

test("a routed recipient that disagrees with its authentic original native witness fails closed", (t) => {
  const { products, compose } = fixture(t);
  const js = [...products].find(([path]) => path.endsWith(".mjs"));
  assert.ok(js);
  // Preserving owner plus valid same basename is not enough to certify a
  // foreign donor if the effective original recipient map route changes.
  const wrongRoute = new Map(products).set(js[0], {
    ...js[1],
    text: js[1].text.replace(route, "https://maps.example.invalid/relocated/"),
  });
  assert.throws(() => compose(wrongRoute), /source map:.*(witness|routed address)/u);
  const raw = products.get(js[0] + ".map");
  assert.ok(raw);
  const map = JSON.parse(raw.text);
  const wrongLabel = new Map(products).set(js[0] + ".map", {
    ...raw,
    text: JSON.stringify({ ...map, sources: ["deep.mts"] }),
  });
  assert.throws(() => compose(wrongLabel), /source map:.*(witness|routed address)/u);
});
