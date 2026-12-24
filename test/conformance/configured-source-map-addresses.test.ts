import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const macro =
  'import type {Quote} from "mprog.ts/meta"; export function keep(x:Quote<number>):Quote<number>{return x;}';
const app =
  'import {keep} from "./q.tmacro" with {type:"macro"};\nexport const n:number = keep(42);\nexport function boom() { throw new Error("actual source"); }\n';
const maps = { sourceMap: true, declarationMap: true };
const hosted = {
  mapRoot: "https://maps.example.invalid/m/",
  sourceRoot: "https://sources.example.invalid/s/",
};

test("a native unescaped tilde in a clean map trailer denotes the same local product, not its percent-spelled sibling", (t) => {
  const f = diskProject(t);
  f.write("src/q.tmacro", macro);
  const source = f.write("src/account~draft.mts", app);
  f.write("src/account%7Edraft.mts", app.replace("actual source", "decoy"));
  f.write("tsconfig.json", config(["src/account~draft.mts"], maps));
  ok(f.mprog("build", "-p", f.cfg));
  const product = f.path("out/account~draft.mjs");
  const result = f.node(
    "--enable-source-maps",
    "--input-type=module",
    "-e",
    `import {boom} from ${JSON.stringify(pathToFileURL(product).href)}; boom();`,
  );
  assert.equal(result.status, 1, result.stderr);
  const at = /at boom \((.+):3:(\d+)\)/u.exec(result.stderr);
  assert.ok(at, result.stderr);
  assert.equal(
    realpathSync.native(at[1].startsWith("file:") ? fileURLToPath(at[1]) : at[1]),
    realpathSync.native(source),
  );
  assert.equal(Number(at[2]), app.split("\n")[2].indexOf("new Error") + 1);
  assert.deepEqual(
    JSON.parse(readFileSync(f.path("out/account~draft.d.mts.map"), "utf8")).sources,
    ["../src/account~draft.mts"],
  );
});

test("native hosted-map delimiters get a located nonwriting diagnostic only when producing the affected maps", (t) => {
  const f = diskProject(t);
  const file = "src/has#hash.mts";
  f.write("src/q.tmacro", macro);
  f.write(file, app);
  const select = (opts: object) => f.write("tsconfig.json", config([file], { ...maps, ...opts }));
  const snapshot = () => [tree(f.path("out")), tree(f.path(".mprog"))];
  select({});
  ok(f.mprog("build", "-p", f.cfg));
  const previous = snapshot();
  select(hosted);
  const message = rejected(f.mprog("build", "-p", f.cfg), /has#hash\.mts: source map:.*mapRoot/iu);
  assert.doesNotMatch(message, /panic:|suppressed during disposal/iu);
  assert.deepEqual(snapshot(), previous);
  ok(f.mprog("check", "-p", f.cfg));
  assert.match(ok(f.mprog("expand", f.path(file), "-p", f.cfg)), /42/u);
  select({ ...hosted, noEmit: true });
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(snapshot(), previous);
  select({ ...hosted, emitDeclarationOnly: true });
  rejected(f.mprog("build", "-p", f.cfg), /has#hash\.mts: source map:/u);
  assert.deepEqual(snapshot(), previous);
  select({ ...hosted, emitDeclarationOnly: true, declarationMap: false });
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(readFileSync(f.path("out/has#hash.mjs.map")), previous[0]["has#hash.mjs.map"]);
});

test("a delimiter outside the actual native emit route or in a declaration-only input is no reason to block hosted maps", (t) => {
  const f = diskProject(t);
  const dir = "src#sdk";
  f.write(`${dir}/q.tmacro`, macro);
  f.write(`${dir}/main.mts`, app);
  f.write(`${dir}/ambient#tag.d.ts`, "export type Tag = string;");
  f.write(
    "tsconfig.json",
    config([`${dir}/main.mts`, `${dir}/ambient#tag.d.ts`], { ...maps, ...hosted, rootDir: dir }),
  );
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(JSON.parse(readFileSync(f.path("out/main.mjs.map"), "utf8")).sources, [
    "main.mts",
  ]);
});

test("ordinary hosted JavaScript and declaration products keep all native bytes", (t) => {
  const f = diskProject(t);
  f.write("src/ordinary~account.mts", "export const n: number = 42;\r\n");
  f.write("tsconfig.json", config(["src/ordinary~account.mts"], { ...maps, ...hosted }));
  ok(f.native("--outDir", f.path("stock")));
  ok(f.mprog("build", "-p", f.cfg));
  const stock = tree(f.path("stock"));
  assert.equal(Object.keys(stock).length, 4);
  for (const [name, bytes] of Object.entries(stock)) {
    assert.deepEqual(readFileSync(f.path(`out/${name}`)), bytes, name);
  }
});

test("transformed hosted maps keep native path punctuation distinct from literal percent names", (t) => {
  const f = diskProject(t);
  const raw = "@scope/main+release";
  const decoy = "%40scope/main%2Brelease";
  const mixed = "@scope/[slot]+literal%20";
  const stems = [raw, decoy, mixed];
  const source = (stem: string) =>
    f.write(`src/${stem}.mts`, app.replace("./q.tmacro", "../q.tmacro"));
  f.write("src/q.tmacro", macro);
  for (const stem of stems) {
    source(stem);
  }
  f.write("src/ordinary.mts", "export const ordinary: number = 73;\r\n");
  f.write(
    "tsconfig.json",
    config([...stems.map((s) => `src/${s}.mts`), "src/ordinary.mts"], { ...maps, ...hosted }),
  );
  ok(f.native("--outDir", f.path("stock")));
  ok(f.mprog("build", "-p", f.cfg));
  const route = (dir: string, stem: string, extension: string) => {
    const bytes = readFileSync(f.path(`${dir}/${stem}.${extension}.map`), "utf8");
    const map = JSON.parse(bytes) as { sources: string[]; sourceRoot: string };
    assert.equal(map.sourceRoot, hosted.sourceRoot);
    assert.equal(map.sources.length, 1);
    return new URL(map.sources[0], map.sourceRoot).href;
  };
  for (const ext of ["mjs", "d.mts"]) {
    const stock = route("stock", raw, ext);
    assert.equal(stock, new URL(`${raw}.mts`, hosted.sourceRoot).href);
    assert.equal(route("out", raw, ext), stock);
    assert.equal(route("out", decoy, ext), hosted.sourceRoot + "%2540scope/main%252Brelease.mts");
    assert.equal(route("out", mixed, ext), hosted.sourceRoot + "@scope/[slot]+literal%2520.mts");
    for (const suffix of [ext, `${ext}.map`]) {
      assert.deepEqual(
        readFileSync(f.path(`out/ordinary.${suffix}`)),
        readFileSync(f.path(`stock/ordinary.${suffix}`)),
      );
    }
  }

  // With maps on disk and just sourceRoot hosted, TS can also emit product
  // names containing a fragment or query delimiter. Neither delimits the URL.
  const tail = process.platform === "win32" ? "#" : "#?";
  const quotedTail = encodeURIComponent(tail);
  const literal = mixed + tail;
  source(literal);
  source(mixed + quotedTail);
  f.write(
    "tsconfig.json",
    config([`src/${literal}.mts`, `src/${mixed}${quotedTail}.mts`], {
      ...maps,
      sourceRoot: hosted.sourceRoot,
    }),
  );
  ok(f.mprog("build", "-p", f.cfg));
  for (const ext of ["mjs", "d.mts"]) {
    const prefix = hosted.sourceRoot + "@scope/[slot]+literal%2520";
    assert.equal(route("out", literal, ext), prefix + quotedTail + ".mts");
    assert.equal(
      route("out", mixed + quotedTail, ext),
      prefix + encodeURIComponent(quotedTail) + ".mts",
    );
  }
});

test("a requested private build helper under a literal # can still run when only clean public products use hosted maps", (t) => {
  const f = diskProject(t);
  f.write("src/dev#macro/helper.mts", "export const n = 42;");
  f.write(
    "src/dev#macro/q.tmacro",
    'import type {Quote} from "mprog.ts/meta"; import {n} from "./helper.mjs"; export function build():Quote<number>{return quote {~{n}};}',
  );
  f.write(
    "src/main.mts",
    'import {build} from "./dev#macro/q.tmacro" with {type:"macro"}; export const n:number=build();',
  );
  f.write("tsconfig.json", config(["src/main.mts"], { ...maps, ...hosted }));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(Object.keys(tree(f.path("out"))).sort(), [
    ".mprog-owner",
    "main.d.mts",
    "main.d.mts.map",
    "main.mjs",
    "main.mjs.map",
  ]);
  const map = JSON.parse(readFileSync(f.path("out/main.mjs.map"), "utf8"));
  assert.deepEqual(map.sources, ["main.mts"]);
  assert.equal(map.sourceRoot, hosted.sourceRoot);
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `import {n} from ${JSON.stringify(pathToFileURL(f.path("out/main.mjs")).href)}; console.log(n)`,
      ),
    ).trim(),
    "42",
  );
});
