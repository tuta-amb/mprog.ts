import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

test("configured saved primitive properties keep native donor types across copies and widening", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/a.mts", "src/b.mts"], {
      paths: { "@ops": ["./src/ops.tmacro"] },
      sourceMap: true,
    }),
  );
  f.write(
    "src/a.mts",
    [
      'import {save} from "@ops" with {type:"macro"};',
      "/*🦊*/ export const parked=save({xs:1},{xs:1});",
      "",
    ].join("\r\n"),
  );
  f.write(
    "src/b.mts",
    'import {parked} from "./a.mjs";import {replay,widen,ordinary} from "@ops" with {type:"macro"};' +
      "const xs:number=3;export const result=[parked,replay().xs,replay().xs,widen().xs,ordinary({xs}).xs,ordinary({xs:xs+1}).xs];",
  );
  const source = (type: string) =>
    f.write(
      "src/ops.tmacro",
      `import type {Quote} from "mprog.ts/meta";
      let held:Quote<{xs:number}>|undefined, exact:Quote<{xs:1}>|undefined;
      export function save(x:Quote<{xs:number}>,y:Quote<{xs:1}>):Quote<number>{held=x;exact=y;return quote{42}}
      export function replay():Quote<{xs:${type}}>{if(!held)throw Error("missing");return held as unknown as Quote<{xs:${type}}>}
      export function widen():Quote<{xs:number}>{if(!exact)throw Error("missing");return exact}
      export function ordinary(x:Quote<{xs:number}>):Quote<{xs:number}>{return x}`,
    );
  source("number");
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
    [42, 1, 1, 1, 3, 4],
  );
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  source("1");
  ok(f.native("--noEmit"));
  const error = rejected(
    f.mprog("build", "-p", f.cfg),
    /primitive property's inferred native type/iu,
  );
  assert.match(error, /a\.mts:2:\d+:/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});
