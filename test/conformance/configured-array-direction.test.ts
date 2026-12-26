import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SourceMap, type SourceMapPayload } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

test("configured array captures prove direction from the original donor before residual effects", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/a.mts", "src/b.mts"], {
      paths: { "@ops": ["./src/ops.tmacro"] },
      sourceMap: true,
    }),
  );
  // The root selection is explicit, not the nearest source tsconfig.
  f.write("src/tsconfig.json", config(["decoy.mts"], { rootDir: ".", outDir: "ignored" }));
  f.write("src/decoy.mts", "export const decoy=0;");
  const donor = [
    'import {save} from "@ops" with {type:"macro"};',
    "/*🦊*/ export const parked=save(2,[91827],[1,2]);",
    "",
  ].join("\r\n");
  f.write("src/a.mts", donor);
  f.write(
    "src/b.mts",
    'import {parked} from "./a.mjs"; import {replay,widen} from "@ops" with {type:"macro"};' +
      "export const result=[parked,...replay(2,[91827]),...widen(),...widen()];",
  );
  const source = (type: string, fail: boolean) =>
    f.write(
      "src/ops.tmacro",
      `import type {Quote} from "mprog.ts/meta";
      let held:Quote<number[]>|undefined, partial:Quote<(1|2)[]>|undefined;
      export function trip():Quote<91827>{${fail ? 'throw Error("RESIDUAL_ARRAY_TRIP")' : "return quote{91827}"}}
      export function save(tag:number,x:Quote<number[]>,y:Quote<(1|2)[]>):Quote<number>{held=x;partial=y;return quote{42}}
      export function replay(tag:number,decoy:Quote<91827[]>):Quote<${type}>{if(!held)throw Error("missing");const v=held as Quote<${type}>;return ${fail ? "quote{(trip(),~{v})}" : "v"}}
      export function widen():Quote<(1|2|3)[]>{if(!partial)throw Error("missing");return partial}`,
    );
  source("number[]", false);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const url = pathToFileURL(f.path("out/b.mjs")).href;
  assert.deepEqual(
    JSON.parse(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `console.log(JSON.stringify((await import(${JSON.stringify(url)})).result))`,
        ),
      ),
    ),
    [42, 91827, 1, 2, 1, 2],
  );
  const js = readFileSync(f.path("out/b.mjs"), "utf8");
  assert.doesNotMatch(js, /\$mprog\$arrayPeer/u);
  const lines = js.slice(0, js.indexOf("91827")).split("\n");
  const mapFile = f.path("out/b.mjs.map");
  const map: SourceMapPayload = JSON.parse(readFileSync(mapFile, "utf8"));
  const hit = new SourceMap(map).findEntry(lines.length - 1, lines.at(-1)?.length ?? 0);
  assert.ok("originalSource" in hit);
  assert.deepEqual(
    [hit.originalLine, hit.originalColumn],
    [1, donor.split("\n")[1].indexOf("91827")],
  );
  assert.equal(
    new URL(hit.originalSource, pathToFileURL(mapFile)).href,
    pathToFileURL(f.path("src/a.mts")).href,
  );
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];

  source("91827[]", true);
  ok(f.native("--noEmit"));
  const error = rejected(f.mprog("build", "-p", f.cfg), /Captured array construction changed/u);
  assert.match(error, /a\.mts:2:\d+:/u);
  assert.doesNotMatch(error, /RESIDUAL_ARRAY_TRIP/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});

for (const [label, capture, run, result, diagnostic] of [
  [
    "anonymous array element",
    "[{v:x}]",
    "console.log(v[0],v[1][0].v.kind)",
    "7 a",
    /Captured array construction changed/u,
  ],
  [
    "authored native typeof in an array alias",
    "()=>{type Alias={v:typeof x};const a={v:x} as Alias;[a]}",
    "v[1]();console.log(v[0],typeof v[1])",
    "7 function",
    /Captured native type query changed when moved/u,
  ],
] as const) {
  test(`configured ${label} cannot change its native same-display nominal owner`, (t) => {
    const f = diskProject(t);
    f.write("tsconfig.json", config(["src/main.mts"]));
    f.write("src/a.mts", "export class Packet{kind:'a'='a';private a=1}");
    f.write("src/b.mts", "export class Packet{kind:'b'='b';private b=2}");
    f.write(
      "src/ops.tmacro",
      `import type {Quote} from "mprog.ts/meta";
      let held:Quote<unknown>|undefined;
      export function stash(v:Quote<unknown>):Quote<number>{held=v;return quote{7}}
      export function replay():Quote<unknown>{if(!held)throw Error("empty");return held}`,
    );
    const source = (same: boolean) =>
      f.write(
        "src/main.mts",
        [
          'import {Packet as A} from "./a.mjs";import {Packet as B} from "./b.mjs";',
          'import {stash,replay} from "./ops.tmacro" with {type:"macro"};',
          `export function run(x:A|B){if(x.kind==="a"){const tag=stash(${capture});return [tag,${same ? "replay()" : "null"}]}else{return [0,${same ? "null" : "replay()"}]}}`,
          "export const result=run(new A());",
        ].join("\n"),
      );
    source(true);
    ok(f.native("--noEmit"));
    ok(f.mprog("build", "-p", f.cfg));
    const url = pathToFileURL(f.path("out/main.mjs")).href;
    assert.equal(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `const v=(await import(${JSON.stringify(url)})).result;${run}`,
        ),
      ).trim(),
      result,
    );
    const before = [tree(f.path("out")), tree(f.path(".mprog"))];
    source(false);
    ok(f.native("--noEmit"));
    const error = rejected(f.mprog("build", "-p", f.cfg), diagnostic);
    assert.match(error, /main\.mts:3:\d+:/u);
    assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
  });
}
