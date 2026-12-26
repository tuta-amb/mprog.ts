import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { compileProject } from "../../src/api.ts";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const retarget = `${meta}
export function retarget(fn:Quote<()=>unknown>):Quote<()=>[]> {
  return fn as unknown as Quote<()=>[]>;
}
export function trip():Quote<void>{throw Error("RESIDUAL EXECUTED")}
`;
const imports = 'import {retarget,trip} from "./ops.tmacro" with {type:"macro"};';

test("a nested return retarget cannot invoke its surviving residual before rejection", async () => {
  await assert.rejects(
    compileProject({
      entry: "main.ts",
      files: {
        "main.ts": `${imports}\nexport const fn=retarget(true?()=>{trip();return []}:()=>[]);`,
        "ops.tmacro": retarget,
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /main\.ts:2:\d+:.*nested function's inferred return or narrowing/i,
      );
      assert.doesNotMatch(error.message, /RESIDUAL EXECUTED/u);
      return true;
    },
  );
});

test("a captured primitive property cannot acquire a narrower literal when a nested inferred return moves", async () => {
  await assert.rejects(
    compileProject({
      entry: "main.ts",
      files: {
        "ops.tmacro": `${meta}export function retarget(fn:Quote<()=>unknown>):Quote<()=>{n:0}>{return fn as Quote<()=>{n:0}>}`,
        "main.ts":
          'import {retarget} from "./ops.tmacro" with {type:"macro"};export const fn=retarget((void 0,()=>({n:0})));',
      },
    }),
    /main\.ts:1:98: Captured primitive property's inferred native type changed when moved/u,
  );
});

test("a nested inferred record from an identifier retains its own native signature return", async () => {
  await assert.rejects(
    compileProject({
      entry: "main.ts",
      files: {
        "ops.tmacro": `${meta}export function retarget(fn:Quote<()=>unknown>):Quote<()=>{n:0}>{return fn as Quote<()=>{n:0}>}`,
        "main.ts":
          'import {retarget} from "./ops.tmacro" with {type:"macro"};const one=0;export const fn=retarget((void 0,()=>({n:one})));',
      },
    }),
    /nested function's inferred return or narrowing/i,
  );
});

test("nested functions with unchanged native signatures stay legal", async () => {
  const result = await compileProject({
    entry: "main.ts",
    files: {
      "ops.tmacro": `${meta}export function keep<T>(fn:Quote<T>):Quote<T>{return fn} export function generic(fn:Quote<unknown>):Quote<unknown>{return fn}`,
      "main.ts":
        'import {keep,generic} from "./ops.tmacro" with {type:"macro"};export const result=[keep([1,2].map(n=>n+1)).join(","),(generic((void 0,<T>(x:T)=>x)) as <T>(x:T)=>T)("binder")];',
    },
  });
  const app = await import(`data:text/javascript,${encodeURIComponent(result.js["main.js"])}`);
  assert.deepEqual(app.result, ["2,3", "binder"]);
});

test("configured saved nested callbacks retain both copies and reject retargeting at their original donor", (t) => {
  const f = diskProject(t);
  const save = `${meta}
    let held:Quote<()=>unknown>|undefined;
    export function save(fn:Quote<()=>unknown>):Quote<number>{held=fn;return quote{0}}
  `;
  const good = `${save}
    export function replay():Quote<(()=>number[])[]>{if(!held)throw Error("missing");const fn=held as Quote<()=>number[]>;
      return quote{[~{fn},~{fn}]}}
  `;
  f.write("src/ops.tmacro", good);
  f.write(
    "src/a.mts",
    'import {save} from "./ops.tmacro" with {type:"macro"};\nexport const held=save(true?()=>[]:()=>[]);',
  );
  f.write(
    "src/b.mts",
    'import {replay} from "./ops.tmacro" with {type:"macro"};export const result=replay().map(f=>f().length);',
  );
  f.write("tsconfig.json", config(["src/a.mts", "src/b.mts"], { sourceMap: true }));
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  const output = pathToFileURL(f.path("out/b.mjs")).href;
  assert.deepEqual(
    JSON.parse(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `console.log(JSON.stringify((await import(${JSON.stringify(output)})).result))`,
        ),
      ),
    ),
    [0, 0],
  );
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  f.write(
    "src/ops.tmacro",
    `${save}
    export function replay():Quote<()=>[]>{if(!held)throw Error("missing");return held as unknown as Quote<()=>[]>}
  `,
  );
  f.write(
    "src/b.mts",
    'import {replay} from "./ops.tmacro" with {type:"macro"};export const result=replay()().length;',
  );
  ok(f.native("--noEmit"));
  const diagnostic = rejected(
    f.mprog("build", "-p", f.cfg),
    /nested function's inferred return or narrowing/i,
  );
  assert.match(diagnostic, /a\.mts:2:\d+:/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});

test("discarded nested callbacks do not require portable inferred type recipes or execute children", async () => {
  const result = await compileProject({
    entry: "main.ts",
    files: {
      "hidden.ts":
        "class Hidden{private brand=1}export function create():Hidden{return new Hidden()}",
      "ops.tmacro": `${meta}export function drop(fn:Quote<unknown>):Quote<number>{return quote{42}}
        export function trip():Quote<void>{throw Error("RESIDUAL EXECUTED")}
      `,
      "main.ts":
        'import {drop,trip} from "./ops.tmacro" with {type:"macro"};import {create} from "./hidden.ts";export const result=drop((true?()=>{trip();return create()}:()=>create()));',
    },
  });
  assert.match(result.js["main.js"], /42/u);
  assert.doesNotMatch(result.js["main.js"], /trip\(|create\(/u);
});
