import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const header = 'import {replay} from "@ops" with {type:"macro"};';
const save = `${meta}
let held:Quote<{xs:unknown[];read():unknown}>|undefined;
export function save(x:Quote<{xs:unknown[];read():unknown}>):Quote<number>{held=x;return quote{42}}
`;
test("configured saved object retains native Array and method inference at the actual donor under later contextual array widening", (t) => {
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
      "/*🦊*/ export const parked=save({xs:[],read(){return []}});",
      "",
    ].join("\r\n"),
  );
  const source = (type: string) =>
    f.write(
      "src/ops.tmacro",
      `${save}export function replay():Quote<${type}>{
      if(!held)throw Error("missing");return held as unknown as Quote<${type}>;
    }`,
    );
  const output = f.path("out/b.mjs");
  f.write(
    "src/b.mts",
    `${header}const object=replay();export const result=[object.xs.length,object.read().length];`,
  );
  source("{xs:number[];read():number[]}");
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const url = pathToFileURL(output).href;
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
    [0, 0],
  );
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];

  for (const [type, diagnostic] of [
    ["{xs:[];read():number[]}", /array literal/i],
    ["{xs:number[];read():[]}", /inferred return or narrowing/i],
  ] as const) {
    source(type);
    ok(f.native("--noEmit"));
    const error = rejected(f.mprog("build", "-p", f.cfg), diagnostic);
    assert.match(error, /a\.mts:2:\d+:/u);
    assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
  }
});
