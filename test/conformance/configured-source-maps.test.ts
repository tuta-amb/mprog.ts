import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { SourceMap, type SourceMapPayload } from "node:module";
import { basename } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  config,
  type DiskProject,
  diskProject,
  ok,
  rejected,
  tree,
} from "../support/configured-project.ts";
import { openEditor } from "../support/editor-client.ts";

const ops = `import type {Quote} from "mprog.ts/meta";
let n: Quote<number> | undefined, fn: Quote<() => never> | undefined;
export function save(x: Quote<number>): Quote<number> { n=x; return quote {0}; }
export function recall(): Quote<number> { if(!n) throw Error("missing number"); return n; }
export function store(x: Quote<() => never>): Quote<number> { fn=x; return quote {0}; }
export function replay(): Quote<() => never> { if(!fn) throw Error("missing fn"); return fn; }
export function twice(x: Quote<number>): Quote<number> {
  return quote {(() => { const helper=~{x}; return helper+~{x}; })()};
}
export function synthetic(): Quote<never> {return quote {(() => {throw new Error("generated fault")})()};}`;
const donor = [
  'import {save,store} from "../ops.tmacro" with {type:"macro"};',
  "/*🦊*/ export const stored = save(89712);",
  '/*🦊*/ export const held = store(() => { throw new Error("copied fault"); });',
  "",
].join("\r\n");
const recipient = [
  'import {recall,replay,twice,synthetic} from "../../ops.tmacro" with {type:"macro"};',
  "/*🦊*/ export const moved = recall();",
  "/*🦊*/ export const repeated = twice(67678);",
  "export const crash = replay();",
  "export function failGenerated() { return synthetic(); }",
  "",
].join("\r\n");
const ordinary = ['export function witness() { /*🦊*/ throw new Error("native fault"); }', ""].join(
  "\r\n",
);
const markedDir = "a %20#🦊";
const recv = "b/deep/main";
const external = { sourceMap: true, declarationMap: true, inlineSources: true };

function project(t: TestContext, first = markedDir) {
  const f = diskProject(t);
  const give = `${first}/main`;
  f.write(`src/${give}.mts`, donor);
  f.write(`src/${recv}.mts`, recipient);
  f.write("src/ordinary.mts", ordinary);
  f.write("src/ops.tmacro", ops);
  // These files exist. Turning a literal percent into a space, or escaping a
  // path for the wrong consumer, must not navigate to a convincing impostor.
  if (first === markedDir) {
    for (const decoy of ["a  #🦊", "a %2520%23🦊", "a %20%23🦊"]) {
      f.write(`src/${decoy}/main.mts`, donor.replace("stored", "decoyX"));
    }
  }
  const select = (options: object, roots: object = {}) => {
    f.write("settings.json", { compilerOptions: roots });
    f.write("tsconfig.json", {
      ...config([`src/${give}.mts`, `src/${recv}.mts`, "src/ordinary.mts"], {
        declarationDir: "out/types",
        ...options,
      }),
      extends: "./settings.json",
    });
  };
  select(external);
  return { f, give, select };
}

/** LSP, TS and native Node maps all report zero-based UTF-16 in these APIs. */
function point(text: string, token: string, occurrence = 0) {
  let offset = -1;
  for (let i = 0; i <= occurrence; i++) {
    offset = text.indexOf(token, offset + 1);
    assert.notEqual(offset, -1, `missing occurrence ${i + 1} of ${token} in ${text}`);
  }
  const lines = text.slice(0, offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 };
}
function artifact(f: DiskProject, path: string) {
  const product = f.path(path);
  const text = readFileSync(product, "utf8");
  // The native trailer is terminal. Never accidentally read an authored
  // sourceMappingURL comment or the first base64-looking string in code.
  const trailer = text
    .trimEnd()
    .split("\n")
    .at(-1)
    ?.match(/^\/\/# sourceMappingURL=(.+)$/u)?.[1];
  assert.ok(trailer, `missing native sourceMappingURL in ${path}`);
  const url = pathToFileURL(product);
  const inline = "data:application/json;base64,";
  const data: SourceMapPayload = JSON.parse(
    trailer.startsWith(inline)
      ? Buffer.from(trailer.slice(inline.length), "base64").toString("utf8")
      : readFileSync(`${product}.map`, "utf8"),
  );
  assert.equal(data.file, basename(product));
  const mapURL = trailer.startsWith(inline) ? url : new URL(trailer, url);
  const base = data.sourceRoot ? new URL(data.sourceRoot.replace(/\/?$/u, "/"), mapURL) : mapURL;
  return { text, data, base, trailer };
}
type Artifact = ReturnType<typeof artifact>;
function exact(map: Artifact, token: string, occurrence = 0) {
  const q = point(map.text, token, occurrence);
  const hit = new SourceMap(map.data).findEntry(q.line, q.character);
  assert.ok("generatedLine" in hit, `no map at ${token}`);
  assert.deepEqual([hit.generatedLine, hit.generatedColumn], [q.line, q.character]);
  return hit;
}
function copied(map: Artifact, token: string, source: string, expectedURL: string, occurrence = 0) {
  const hit = exact(map, token, occurrence);
  const p = point(source, token);
  assert.deepEqual([hit.originalLine, hit.originalColumn], [p.line, p.character], token);
  assert.equal(new URL(hit.originalSource, map.base).href, expectedURL, token);
}
function gap(map: Artifact, token: string, occurrence = 0) {
  const q = point(map.text, token, occurrence);
  // Confirm the canonical gap even if the pinned Node decoder itself
  // mishandles an unterminated final one-field segment. The unmodified
  // payload must ALSO leave the point unmapped in the actual consumer.
  for (const mappings of [map.data.mappings + ";", map.data.mappings]) {
    const hit = new SourceMap({ ...map.data, mappings }).findEntry(q.line, q.character);
    assert.ok("generatedLine" in hit, token);
    assert.equal(hit.generatedLine, q.line, token);
    assert.equal(hit.originalSource, undefined, `generated ${token} falsely inherited a source`);
    assert.equal(hit.originalColumn, undefined, token);
  }
}
function stack(f: DiskProject, module: string, fn: string, marker: string) {
  const result = f.node(
    "--enable-source-maps",
    "--input-type=module",
    "-e",
    `import { ${fn} } from ${JSON.stringify(pathToFileURL(f.path(module)).href)};
try { ${fn}(); } catch (e) {
  if (e.message !== ${JSON.stringify(marker)}) throw e;
  console.log(e.stack.split("\\n")[1]); process.exitCode=17;
}`,
  );
  assert.equal(result.status, 17, result.stdout + result.stderr);
  return result.stdout.trim();
}
function atFrame(frame: string, file: string, source: string, token: string) {
  const { line, character } = point(source, token);
  const pos = `:${line + 1}:${character + 1}`;
  // In CI a Windows temp directory can have a short and long spelling.
  // Permit both *for this file*; never compare only a basename or substring.
  const paths = [file, realpathSync.native(file)].flatMap((path) => [
    path,
    pathToFileURL(path).href,
  ]);
  assert.ok(
    paths.some((path) => frame.endsWith(`${path}${pos}`) || frame.endsWith(`${path}${pos})`)),
    `expected ${file}${pos}, got ${frame}`,
  );
}
async function navigation(f: DiskProject, out: string, give: string) {
  // A separate downstream project sees only the published declarations via
  // these module names, not an editor opening the upstream source directly.
  const use = [
    'import { stored } from "built-a";',
    'import { moved } from "built-b";',
    "export const result = stored + moved;",
    "// @ts-expect-error The macro's declared public number is not the saved literal.",
    "export const narrow: 89712 = moved;",
    "",
  ].join("\n");
  f.write("client/tsconfig.json", {
    compilerOptions: {
      module: "nodenext",
      target: "es2022",
      strict: true,
      types: [],
      paths: {
        "built-a": [`../${out}/types/${give}.d.mts`],
        "built-b": [`../${out}/types/${recv}.d.mts`],
      },
    },
    files: ["use.mts"],
  });
  const uri = pathToFileURL(f.write("client/use.mts", use)).href;
  const editor = await openEditor(f.path("client"));
  try {
    await editor.open(uri, use);
    assert.deepEqual(await editor.diagnostics(uri), []);
    for (const [symbol, src, actual] of [
      ["stored", give, donor],
      ["moved", recv, recipient],
    ]) {
      const defs = await editor.definitions(uri, point(use, symbol));
      assert.ok(defs);
      const locations = Array.isArray(defs) ? defs : [defs];
      assert.equal(locations.length, 1);
      const [location] = locations;
      assert.equal(
        realpathSync.native(fileURLToPath(location.uri)),
        realpathSync.native(f.path(`src/${src}.mts`)),
      );
      const start = point(actual, symbol);
      assert.deepEqual(location.range, {
        start,
        end: { line: start.line, character: start.character + symbol.length },
      });
    }
  } finally {
    await editor.close();
  }
}
function native(f: DiskProject) {
  ok(f.native("--outDir", f.path("stock"), "--declarationDir", f.path("stock/types")));
}
test("native control: original declaration definitions and a real Node stack select authored UTF-16 locations", async (t) => {
  const { f, give } = project(t);
  native(f);
  await navigation(f, "stock", give);
  const map = artifact(f, "stock/ordinary.mjs");
  copied(map, "new Error", ordinary, pathToFileURL(f.path("src/ordinary.mts")).href);
  atFrame(
    stack(f, "stock/ordinary.mjs", "witness", "native fault"),
    f.path("src/ordinary.mts"),
    ordinary,
    "new Error",
  );
});

test("configured external maps: actual saved/duplicated syntax, generated gaps, stock declarations and mixed native products", async (t) => {
  const { f, give, select } = project(t);
  // Positive no-map control: the builder really did save in a sibling and
  // replay outside it, not rediscover equal text in the recipient's source.
  select({});
  ok(f.mprog("build", "-p", f.cfg));
  const file = `out/${recv}.mjs`;
  const run = f.node(
    "--input-type=module",
    "-e",
    `import {moved,repeated} from ${JSON.stringify(pathToFileURL(f.path(file)).href)};console.log([moved,repeated])`,
  );
  assert.match(ok(run), /89712, 135356/u);
  select(external);
  native(f);
  ok(f.mprog("build", "-p", f.cfg));
  for (const name of [
    "ordinary.mjs",
    "ordinary.mjs.map",
    "types/ordinary.d.mts",
    "types/ordinary.d.mts.map",
  ]) {
    assert.deepEqual(
      readFileSync(f.path(`out/${name}`)),
      readFileSync(f.path(`stock/${name}`)),
      name,
    );
  }
  const js = artifact(f, file);
  const a = pathToFileURL(f.path(`src/${give}.mts`)).href;
  const b = pathToFileURL(f.path(`src/${recv}.mts`)).href;
  copied(js, "89712", donor, a);
  assert.equal(js.text.split("67678").length, 3);
  for (const i of [0, 1]) {
    copied(js, "67678", recipient, b, i);
  }
  copied(js, 'new Error("copied fault")', donor, a);
  const helper = /\bconst ([\w$]+)\s*=\s*\(*67678/u.exec(js.text)?.[1];
  assert.ok(helper, "expected a real generated binder around the two copies");
  for (const i of [0, 1]) {
    gap(js, helper, i);
  }
  assert.ok(!js.data.names.includes(helper));
  const decl = artifact(f, `out/types/${recv}.d.mts`);
  assert.equal("sourcesContent" in decl.data, false, "TS omits content from declaration maps");
  gap(decl, "number"); // The native declaration emitter points at the generated result seal.
  const signature = exact(decl, "repeated");
  const wanted = point(recipient, "repeated");
  assert.deepEqual(
    [signature.originalLine, signature.originalColumn],
    [wanted.line, wanted.character],
  );
  await navigation(f, "out", give);
  atFrame(stack(f, file, "crash", "copied fault"), f.path(`src/${give}.mts`), donor, "new Error");
  atFrame(
    stack(f, file, "failGenerated", "generated fault"),
    f.path(file),
    js.text,
    'new Error("generated fault")',
  );
});

test("configured inline JS includes the original decoded snapshots of both callers, not expansion or build modules", (t) => {
  const { f, give, select } = project(t);
  // An earlier sourceMappingURL-like string is application data, not a trailer.
  const original =
    recipient +
    'export const comment = "//# sourceMappingURL=data:application/json;base64,e30=";\r\n';
  f.write(`src/${recv}.mts`, "\uFEFF" + original);
  select({ inlineSourceMap: true, inlineSources: true, declarationMap: true });
  ok(f.mprog("build", "-p", f.cfg));
  const file = `out/${recv}.mjs`;
  assert.equal(existsSync(f.path(file + ".map")), false);
  const js = artifact(f, file);
  assert.match(js.trailer, /^data:/u);
  assert.ok(js.text.includes('"//# sourceMappingURL=data:application/json;base64,e30="'));
  const a = pathToFileURL(f.path(`src/${give}.mts`)).href;
  const b = pathToFileURL(f.path(`src/${recv}.mts`)).href;
  copied(js, "89712", donor, a);
  copied(js, "67678", original, b, 1);
  assert.deepEqual(
    js.data.sources
      .map((name, i) => {
        assert.ok(name);
        return [new URL(name, js.base).href, js.data.sourcesContent[i]];
      })
      .sort(),
    [
      [a, donor],
      [b, original],
    ].sort(),
  );
  assert.equal("sourcesContent" in artifact(f, `out/types/${recv}.d.mts`).data, false);
  atFrame(stack(f, file, "crash", "copied fault"), f.path(`src/${give}.mts`), donor, "new Error");
});

for (const [mode, roots] of [
  ["relative", { mapRoot: "routing/maps", sourceRoot: "../original/" }],
  [
    "HTTPS",
    {
      mapRoot: "https://maps.example.invalid/routing/",
      sourceRoot: "https://source.example.invalid/ts/",
    },
  ],
  [
    "HTTPS-relative",
    { mapRoot: "https://maps.example.invalid/routing/", sourceRoot: "../original/" },
  ],
] as const) {
  test(`configured ${mode} inherited roots: a moved token retains the donor's native logical URL at another depth`, (t) => {
    const { f, give, select } = project(t, mode === "relative" ? "a" : "@scope+sdk[v1]");
    select(external, roots);
    native(f);
    const left = artifact(f, `stock/${give}.mjs`);
    const right = artifact(f, `stock/${recv}.mjs`);
    const label = (m: Artifact) => {
      assert.equal(m.data.sources.length, 1);
      const [name] = m.data.sources;
      assert.ok(name);
      return new URL(name, m.base).href;
    };
    ok(f.mprog("build", "-p", f.cfg));
    const js = artifact(f, `out/${recv}.mjs`);
    assert.equal(js.trailer, right.trailer);
    assert.equal(js.data.sourceRoot, right.data.sourceRoot);
    copied(js, "89712", donor, label(left));
    copied(js, "67678", recipient, label(right), 1);
    const types = artifact(f, `out/types/${recv}.d.mts`);
    const stockTypes = artifact(f, `stock/types/${recv}.d.mts`);
    assert.equal(types.trailer, stockTypes.trailer);
    assert.equal(types.data.sourceRoot, stockTypes.data.sourceRoot);
    assert.equal(types.data.sources.includes(stockTypes.data.sources[0]), true);
  });
}

test("inherited emitBOM changes the public encoding, never native proof or mapped positions", async (t) => {
  const { f, give, select } = project(t);
  f.write(`src/${give}.mts`, `\uFEFF${donor}`);
  const js = `${recv}.mjs`;
  const decl = `types/${recv}.d.mts`;
  for (const [bom, maps] of [
    [true, true],
    [false, true],
    [true, false],
  ] as const) {
    select(
      {
        sourceMap: maps,
        inlineSources: maps,
        declaration: maps,
        declarationMap: maps,
        declarationDir: maps ? "out/types" : undefined,
        newLine: "crlf",
      },
      { emitBOM: bom },
    );
    const stock = `stock-${bom}-${maps}`;
    ok(
      f.native(
        "--outDir",
        f.path(stock),
        ...(maps ? ["--declarationDir", f.path(`${stock}/types`)] : []),
      ),
    );
    ok(f.mprog("build", "-p", f.cfg));
    const actual = (name: string) => readFileSync(f.path(`out/${name}`));
    for (const name of maps ? [js, `${js}.map`, decl, `${decl}.map`] : [js]) {
      assert.equal(
        actual(name).subarray(0, 3).equals(Buffer.from("\uFEFF")),
        bom && !name.endsWith(".map"),
        name,
      );
      const sibling = name.replace(recv, "ordinary");
      assert.deepEqual(actual(sibling), readFileSync(f.path(`${stock}/${sibling}`)), sibling);
    }
    assert.equal(existsSync(f.path(`out/${decl}`)), maps);
    assert.equal(existsSync(f.path(`out/${js}.map`)), maps);
    if (maps) {
      assert.deepEqual(artifact(f, `out/${js}`).data.sourcesContent, [recipient, donor]);
      assert.equal("sourcesContent" in artifact(f, `out/${decl}`).data, false);
      atFrame(
        stack(f, `out/${js}`, "crash", "copied fault"),
        f.path(`src/${give}.mts`),
        donor,
        "new Error",
      );
      if (bom) {
        await navigation(f, "out", give);
      }
    }
  }
  const previous = [tree(f.path("out")), tree(f.path(".mprog"))];
  f.write(`src/${recv}.mts`, recipient.replace("twice(67678)", 'twice("not a number")'));
  rejected(f.mprog("build", "-p", f.cfg), /TS2345/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], previous);
});
