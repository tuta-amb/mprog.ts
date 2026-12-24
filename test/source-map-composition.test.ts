import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { basename, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decode, encode } from "@jridgewell/sourcemap-codec";
import { openConfiguredProject } from "../src/configured-native.ts";
import { composeSourceMaps, type NativeProducts } from "../src/source-map-composition.ts";
import { certifyOrigins } from "../src/source-map-points.ts";
import type { MapProvenance, OriginRun } from "../src/source-map-provenance.ts";
import { config, diskProject, put } from "./support/configured-project.ts";
import { openEditor } from "./support/editor-client.ts";

const authored = "// 🦊 copy\r\nexport const n = 116;\r\n";
const donorText = "// 🦊 saved\r\nexport const n = 789;\r\n";
const retained = "export const n = ";
const expansion = `// generated\n${retained}789;\r\n`;

function fixture(t: TestContext, options = {}, recipient = "a.ts") {
  const f = diskProject(t);
  const aPath = f.write(`src/${recipient}`, `\uFEFF${authored}`);
  const bPath = f.write("src/deep/b.ts", donorText);
  f.write(
    "tsconfig.json",
    config([`src/${recipient}`, "src/deep/b.ts"], {
      declarationDir: "out/types",
      declarationMap: true,
      sourceMap: true,
      inlineSources: true,
      ...options,
    }),
  );
  const session = openConfiguredProject(f.cfg, []);
  const a = session.base.program.getSourceFile(aPath)?.fileName;
  const b = session.base.program.getSourceFile(bPath)?.fileName;
  assert.ok(a && b);
  const final = session.open([[a, expansion]], "application");
  t.after(() => {
    final.dispose();
    session[Symbol.dispose]();
  });
  const app = session.select(final);
  const native = app.program.emitToString();
  assert.deepEqual(native.diagnostics, []);
  const rows: MapProvenance = [
    [
      a,
      [
        ["// generated\n".length],
        ["export const ".length, a, authored.indexOf(retained)],
        [1, b, donorText.indexOf("n =")],
        [3, a, authored.indexOf(" =")],
        [3, b, donorText.indexOf("789")],
        [3, a, authored.indexOf(";")],
      ],
    ],
  ];
  const expanded = new Map([
    [a, expansion],
    [b, donorText],
  ]);
  const applications = new Set(expanded.keys());
  const products: NativeProducts = native.outputFiles;
  const compose = (proof: MapProvenance | undefined, outputs = products) =>
    composeSourceMaps(session.base, app, applications, expanded, proof, outputs);
  const product = (end: string) => {
    const entry = [...products].find(([path]) => path.endsWith(end));
    assert.ok(entry, end);
    return entry;
  };
  return { f, a, b, rows, expanded, applications, products, compose, product, app, session };
}

test("native JS and declaration slots compose against real UTF-16 origins without rewriting an unchanged sibling", (t) => {
  const { product, rows, compose, products } = fixture(t);
  const planned = compose(rows);
  for (const [path, output] of products) {
    if (basename(path).startsWith("b.")) {
      assert.equal(planned.get(path), output.text);
    }
  }
  const js = JSON.parse(planned.get(product("/a.js.map")[0]) ?? "");
  assert.deepEqual(js.sources, ["../src/a.ts", "../src/deep/b.ts"]);
  assert.deepEqual(js.sourcesContent, [authored, donorText]);
  const lines = decode(js.mappings);
  const at = (token: string) => {
    const text = planned.get(product("/a.js")[0]) ?? "";
    const line = text.split("\n").findIndex((s) => s.includes(token));
    return lines[line].find((s) => s[0] === text.split("\n")[line].indexOf(token));
  };
  assert.deepEqual(at("789")?.slice(1), [1, 1, "export const n = ".length]);
  assert.equal(at("// generated")?.length, 1);
  const dts = JSON.parse(planned.get(product("/a.d.ts.map")[0]) ?? "");
  assert.equal(dts.sourcesContent, undefined);
  assert.ok(
    decode(dts.mappings)
      .flat()
      .some((s) => s[1] === 1),
  );
});

test("absent, duplicate, forged, mismatched and partial provenance fail before publication", (t) => {
  const { a, b, rows, compose } = fixture(t);
  for (const bad of [
    undefined,
    [],
    [...rows, ...rows],
    [[b, [[donorText.length]]]],
    [[a, [[0]]]],
    [[a, [[2 ** 53]]]],
    [[a, [[expansion.length, a, 0]]]],
    [[a, [[expansion.length, "/outside/declaration.d.ts", 0]]]],
    [[a, [[1, a, authored.length], [expansion.length - 1]]]],
    [[a, [[expansion.length - 1]]]],
  ] as (MapProvenance | undefined)[]) {
    assert.throws(() => compose(bad), /provenance|source map/iu);
  }
});

test("native map metadata, source content, VLQ, owners and real line bounds are checked", (t) => {
  const { a, b, rows, compose, product, products } = fixture(t);
  const [name, map] = product("/a.js.map");
  const data = JSON.parse(map.text);
  const patched = (d: object) =>
    new Map(products).set(name, { sourceFileName: a, text: JSON.stringify({ ...data, ...d }) });
  for (const bad of [
    { file: "other.js" },
    { sources: ["wrong-owner.ts"] },
    { sourcesContent: ["expanded?"] },
    { version: 2 },
    { sourceRoot: "https://another.example.invalid/", sources: ["a.ts"] },
    { mappings: "?[[," },
    { mappings: "AAAA,DAAA" },
    { mappings: "ACA" },
    { mappings: encode([[[0, 1, 0, 0]]]) },
    { mappings: encode([[[0, 0, 0, 999]]]) },
    { mappings: encode([[[999, 0, 0, 0]]]) },
    { mappings: encode([[[0, 0, 0, 0, 5]]]) },
    { mappings: encode([[], [], [], [], [], [[0]]]) },
  ]) {
    assert.throws(() => compose(rows, patched(bad)), /source map/iu, JSON.stringify(bad));
  }
  const unexpected = new Map(products).set(`${name}.other`, { sourceFileName: a, text: "unknown" });
  assert.throws(() => compose(rows, unexpected), /source map/iu);
  const missing = new Map(products);
  missing.delete(name);
  assert.throws(() => compose(rows, missing), /source map/iu);
  const wrong = new Map(products).set(name, { ...map, sourceFileName: b });
  assert.throws(() => compose(rows, wrong), /source map/iu);
});

test("identical expanded bytes can still have a foreign or generated origin; a certified identity keeps native bytes", (t) => {
  const { b, rows, compose, product } = fixture(t);
  const [path, original] = product("/b.js.map");
  assert.equal(compose([...rows, [b, [[donorText.length, b, 0]]]]).get(path), original.text);
  const changed = JSON.parse(compose([...rows, [b, [[donorText.length]]]]).get(path) ?? "");
  assert.ok(
    decode(changed.mappings)
      .flat()
      .every((point) => point.length === 1),
  );
  assert.ok(
    changed.mappings.endsWith(";"),
    "actual following native trailer line terminates the final barrier",
  );
  assert.deepEqual(changed.sourcesContent, [donorText]);
});

test("an inline payload changes alone: retain code, BOM, fake authored trailer, native names only on exact tokens", (t) => {
  const { rows, compose, product, products } = fixture(t, {
    inlineSourceMap: true,
    sourceMap: false,
    emitBOM: true,
  });
  const [path, code] = product("/a.js");
  const marker = "//# sourceMappingURL=data:application/json;base64,";
  const start = code.text.lastIndexOf(marker) + marker.length;
  const map = JSON.parse(Buffer.from(code.text.slice(start), "base64").toString("utf8"));
  // Native generated/map positions are bounded in decoded (BOM-less) text.
  // Keep the same line count while installing a lookalike earlier directive.
  const prefix = code.text
    .slice(0, start)
    .replace("// generated", "//# sourceMappingURL=unrelated.js.map");
  const named = {
    ...map,
    names: ["invented", "n"],
    mappings: encode([
      [[0, 0, 0, 0, 0]],
      [
        [0, 0, 1, 0, 0],
        [13, 0, 1, 13, 1],
      ],
    ]),
  };
  const outputs = new Map(products).set(path, {
    ...code,
    text: prefix + Buffer.from(JSON.stringify(named)).toString("base64"),
  });
  const codeOut = compose(rows, outputs).get(path) ?? "";
  assert.equal(codeOut.slice(0, prefix.length), prefix);
  const actual = JSON.parse(Buffer.from(codeOut.slice(prefix.length), "base64").toString("utf8"));
  assert.deepEqual(actual.names, ["n"]);
  assert.deepEqual(decode(actual.mappings)[0], [[0]]);
  assert.deepEqual(decode(actual.mappings)[1], [
    [0, 0, 1, 0],
    [13, 1, 1, 13, 0],
  ]);
  assert.deepEqual(actual.sourcesContent, [authored, donorText]);
});

test("foreign hosted/relative source labels resolve using the donor's own native effective base", (t) => {
  for (const route of [
    {
      sourceRoot: "https://sources.example.invalid/project/",
      mapRoot: "https://maps.example.invalid/project/",
    },
    { sourceRoot: "../authored/", mapRoot: "./maps" },
    { sourceRoot: "/public/", mapRoot: "https://maps.example.invalid/maps/" },
    { sourceRoot: "//cdn.example.invalid/public/", mapRoot: "https://maps.example.invalid/maps/" },
  ]) {
    const { rows, compose, product } = fixture(t, route);
    const result = compose(rows);
    const [path, native] = product("/a.js.map");
    const map = JSON.parse(result.get(path) ?? "");
    assert.equal(map.sourceRoot, JSON.parse(native.text).sourceRoot);
    const [donor, dmap] = product("/b.js.map");
    const d = JSON.parse(dmap.text);
    const baseURL = (key: string) => {
      const raw = result.get(key) ?? "";
      const target = raw.slice(
        raw.lastIndexOf("//# sourceMappingURL=") + "//# sourceMappingURL=".length,
      );
      return new URL(target, pathToFileURL(key));
    };
    const target = (key: string, root: string, label: string) =>
      new URL(label, new URL(root, baseURL(key.slice(0, -4)))).href;
    assert.equal(
      target(path, map.sourceRoot, map.sources[1]),
      target(donor, d.sourceRoot, d.sources[0]),
    );
  }
});

test("a transformed hosted map cannot leak a machine-local file URL from TypeScript", (t) => {
  const { rows, compose } = fixture(t, { mapRoot: "https://maps.example.invalid/project/" });
  assert.throws(() => compose(rows), /source map:.*(machine|portable)/u);
});

test("Node stacks and stock declaration navigation select the literal percent/fragment filename, not a sibling decoy", async (t) => {
  const f = diskProject(t);
  const name = process.platform === "win32" ? "literal%20#🦊" : "literal%20#?🦊";
  const raw = "export function crash() {\r\n  /*🦊*/ throw new Error('literal stack');\r\n}\r\n";
  const physical = f.write(`src/${name}.mts`, raw);
  f.write(`src/${name.replace("%20", " ")}.mts`, "throw new Error('decoy');\n");
  f.write(`src/${name.replace("#", "%23").replace("?", "%3F")}.mts`, "throw new Error('decoy');\n");
  f.write(
    "tsconfig.json",
    config([`src/${name}.mts`], { sourceMap: true, declaration: true, declarationMap: true }),
  );
  using session = openConfiguredProject(f.cfg, []);
  const owner = session.base.program.getSourceFile(physical)?.fileName;
  assert.ok(owner);
  const header = "// generated header\n";
  const expanded = header + raw;
  using final = session.open([[owner, expanded]], "application");
  const project = session.select(final);
  const result = composeSourceMaps(
    session.base,
    project,
    new Set([owner]),
    new Map([[owner, expanded]]),
    [[owner, [[header.length], [raw.length, owner, 0]]]],
    project.program.emitToString().outputFiles,
  );
  for (const [path, text] of result) {
    put(path, text);
  }
  const url = pathToFileURL(f.path(`out/${name}.mjs`));
  const child = f.node(
    "--enable-source-maps",
    "--input-type=module",
    "-e",
    `import {crash} from ${JSON.stringify(url.href)}; crash();`,
  );
  assert.notEqual(child.status, 0);
  const frame = child.stderr.split("\n").find((line) => line.includes("at crash ("));
  const at = frame && /\((.*):(\d+):(\d+)\)/u.exec(frame);
  assert.ok(at, child.stderr);
  const file = at[1].startsWith("file:") ? fileURLToPath(at[1]) : at[1];
  assert.equal(relative(realpathSync.native(file), realpathSync.native(physical)), "");
  assert.deepEqual(
    [Number(at[2]), Number(at[3])],
    [2, raw.split("\r\n")[1].indexOf("new Error") + 1],
  );
  f.write("client/tsconfig.json", {
    compilerOptions: {
      module: "nodenext",
      strict: true,
      types: [],
      paths: { built: [`../out/${name}.d.mts`] },
    },
    files: ["use.mts"],
  });
  const use = 'import { crash } from "built";\ncrash();\n';
  const uri = pathToFileURL(f.write("client/use.mts", use)).href;
  const editor = await openEditor(f.path("client"));
  try {
    await editor.open(uri, use);
    assert.deepEqual(await editor.diagnostics(uri), []);
    const definitions = await editor.definitions(uri, { line: 0, character: use.indexOf("crash") });
    assert.ok(definitions);
    const links = Array.isArray(definitions) ? definitions : [definitions];
    assert.equal(links.length, 1);
    assert.equal(
      relative(realpathSync.native(fileURLToPath(links[0].uri)), realpathSync.native(physical)),
      "",
    );
    assert.deepEqual(links[0].range.start, { line: 0, character: raw.indexOf("crash") });
  } finally {
    await editor.close();
  }
});

test("certificate validation decodes each potentially large original native text once, not once per run", (t) => {
  const { session, app, applications, expanded, rows, a } = fixture(t);
  const sf = session.base.program.getSourceFile(a);
  assert.ok(sf);
  // The pinned native originalText getter decodes the full UTF-8 buffer on
  // each read. Count actual reads across one-character proof intervals.
  const text = sf.originalText;
  let reads = 0;
  Object.defineProperty(sf, "originalText", {
    configurable: true,
    get: () => {
      reads++;
      return text;
    },
  });
  try {
    const tiny = rows[0][1].flatMap((run) =>
      Array.from(
        { length: run[0] },
        (_, i): OriginRun => (run.length === 1 ? [1] : [1, run[1], run[2] + i]),
      ),
    );
    certifyOrigins(session.base, app, applications, expanded, [[a, tiny]]);
    assert.equal(reads, 1);
  } finally {
    Reflect.deleteProperty(sf, "originalText");
  }
});

test("a local physical recipient with an escaped URL character may use an exact donor without a native map", (t) => {
  const { rows, b, compose, product, products } = fixture(t, {}, "z@main.ts");
  const absent = new Map([...products].filter(([, v]) => v.sourceFileName !== b));
  const [path] = product("/z@main.js.map");
  const data = JSON.parse(compose(rows, absent).get(path) ?? "");
  const donor = data.sources.findIndex(
    (label: string) => relative(fileURLToPath(new URL(label, pathToFileURL(path))), b) === "",
  );
  assert.notEqual(donor, -1);
  assert.ok(
    decode(data.mappings)
      .flat()
      .some((segment) => segment[1] === donor),
  );
});
