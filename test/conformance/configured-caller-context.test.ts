import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SourceMap, type SourceMapPayload } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  config,
  type DiskProject,
  diskProject,
  ok,
  rejected,
  tree,
} from "../support/configured-project.ts";

const meta = 'import type { Quote } from "mprog.ts/meta";';
function evaluate(f: DiskProject, module: string) {
  const url = pathToFileURL(f.path(module)).href;
  return JSON.parse(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `console.log(JSON.stringify((await import(${JSON.stringify(url)})).result))`,
      ),
    ),
  );
}

test("a saved, duplicated inline function keeps its first caller's native type and both original map locations", (t) => {
  const f = diskProject(t);
  f.write(
    "src/ops.tmacro",
    `${meta}
let saved:Quote<(value:number)=>string>|undefined;
export function store(fn:Quote<(value:number)=>string>):Quote<number>{saved=fn;return quote{0}}
export function replay(decoy:Quote<(text:string)=>number>):Quote<string[]>{
  if(!saved)throw Error("missing callback");
  const fn=saved;
  return quote {[(~{fn})(42),(~{fn})(7)]};
}`,
  );
  const donor = [
    'import {store} from "./ops.tmacro" with {type:"macro"};',
    "/*🦊*/ export const held = store(value => value.toFixed(1));",
    "",
  ].join("\r\n");
  f.write("src/a.mts", donor);
  f.write(
    "src/b.mts",
    [
      'import {replay} from "./ops.tmacro" with {type:"macro"};',
      "/*🦊*/ export const result = replay(text => text.length);",
      "",
    ].join("\r\n"),
  );
  f.write(
    "tsconfig.json",
    config(["src/a.mts", "src/b.mts"], { sourceMap: true, inlineSources: true }),
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(evaluate(f, "out/b.mjs"), ["42.0", "7.0"]);
  const js = readFileSync(f.path("out/b.mjs"), "utf8");
  const payload: SourceMapPayload = JSON.parse(readFileSync(f.path("out/b.mjs.map"), "utf8"));
  const result = new SourceMap(payload);
  const matches = [...js.matchAll(/\btoFixed\b/gu)];
  assert.equal(matches.length, 2);
  for (const match of matches) {
    const rows = js.slice(0, match.index).split("\n");
    const point = { line: rows.length - 1, column: rows.at(-1)?.length ?? 0 };
    const frame = result.findEntry(point.line, point.column);
    assert.ok("generatedLine" in frame);
    assert.deepEqual([frame.generatedLine, frame.generatedColumn], [point.line, point.column]);
    assert.equal(
      new URL(frame.originalSource, pathToFileURL(f.path("out/b.mjs.map"))).href,
      pathToFileURL(f.path("src/a.mts")).href,
    );
    assert.deepEqual(
      [frame.originalLine, frame.originalColumn],
      [1, donor.split("\n")[1].indexOf("toFixed")],
    );
  }
});

test("configured quote trials bind their actual runtime import and observe the native string type before residual execution", (t) => {
  const f = diskProject(t);
  f.write(
    "src/main.mts",
    'import {row} from "./ops.tmacro" with {type:"macro"}; const format=()=> "WRONG SHADOW"; export const result=[row(),format()];',
  );
  f.write(
    "src/inspect.tmacro",
    'import {getTypeArg,type Quote} from "mprog.ts/meta";export function inspect<T extends string>(x:Quote<T>):Quote<string>{const t=getTypeArg<T>();if(t.kind!=="string")throw new Error("wrong native selection before residual");return quote{~{t.kind}}}',
  );
  f.write("src/runtime.mts", "export function format(s:string){return s.toUpperCase()}");
  f.write(
    "src/ops.tmacro",
    `${meta}import {inspect} from "./inspect.tmacro" with {type:"macro"};import {format} from "./runtime.mjs";export function row():Quote<string>{const x=quote{"m"};return quote{format(inspect(~{x}))}}`,
  );
  f.write("tsconfig.json", config(["src/main.mts", "src/runtime.mts"]));
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(evaluate(f, "out/main.mjs"), ["STRING", "WRONG SHADOW"]);
  const output = readFileSync(f.path("out/main.mjs"), "utf8");
  assert.equal([...output.matchAll(/from "\.\/runtime\.mjs"/gu)].length, 1);
  assert.doesNotMatch(output, /\$mprog\$contextPeer|\.tmacro/u);
});

test("an incompatible configured quote rejects before invoking its residual and preserves the last published project", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.mts"]));
  f.write(
    "src/main.mts",
    'import {row} from "./ops.tmacro" with {type:"macro"}; export const result=row().extra;',
  );
  f.write(
    "src/ops.tmacro",
    `${meta}export function row():Quote<{extra:string}>{return quote{({extra:"ok"})}}`,
  );
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(evaluate(f, "out/main.mjs"), "ok");
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  f.write(
    "src/trip.tmacro",
    `${meta}export function trip():Quote<number>{throw Error("RESIDUAL EXECUTED")}`,
  );
  f.write(
    "src/ops.tmacro",
    `${meta}import {trip} from "./trip.tmacro" with {type:"macro"};
export function row():Quote<{extra:string}>{const q:Quote<{extra:number;read():number}>=quote{({extra:42,read(){return trip()}})};return q as unknown as Quote<{extra:string}>;}`,
  );
  ok(f.native("--noEmit"));
  const diagnostic = rejected(
    f.mprog("build", "-p", f.cfg),
    /not assignable|construction context/u,
  );
  assert.doesNotMatch(diagnostic, /RESIDUAL EXECUTED/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});

test("configured native class construction preserves parameter-property owners only for the direct public result", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.mts"]));
  f.write(
    "src/main.mts",
    'import {make} from "./ops.tmacro" with {type:"macro"};export const instance=make();export const result=Reflect.get(instance,"total");',
  );
  f.write(
    "src/ops.tmacro",
    `${meta}export function make():Quote<object>{
    return quote{new (class{total:number;constructor(public x:number,private bonus=x+2){this.total=this.x+this.bonus}})(20)};
  }`,
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(evaluate(f, "out/main.mjs"), 42);
  const consumer = f.write(
    "client/use.mts",
    [
      'import {instance} from "../out/main.mjs";',
      "export const value: object = instance;",
      "// @ts-expect-error The generated class surface is not the public ABI.",
      "instance.total;",
    ].join("\n"),
  );
  ok(
    f.node(
      fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json"))),
      "--ignoreConfig",
      "--noEmit",
      "--strict",
      "--module",
      "nodenext",
      consumer,
    ),
  );
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  f.write(
    "src/trip.tmacro",
    `${meta}export function trip():Quote<number>{throw Error("RESIDUAL EXECUTED")}`,
  );
  f.write(
    "src/ops.tmacro",
    `${meta}import {trip} from "./trip.tmacro" with {type:"macro"};
export function make():Quote<object>{const q:Quote<object>=quote{new (class{sentinel=trip();constructor(private readonly tag:number){}})(21)};return quote{({nested:~{q}})}}`,
  );
  ok(f.native("--noEmit"));
  const message = rejected(
    f.mprog("build", "-p", f.cfg),
    /unnameable native class.*original returned quote/u,
  );
  assert.doesNotMatch(message, /RESIDUAL EXECUTED/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});

test("configured callback covariance follows only the actual captured formal across an aliased marked import", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.mts"], { paths: { "@ops": ["./src/ops.tmacro"] } }));
  f.write(
    "src/ops.tmacro",
    `${meta}
export function discard(fn:Quote<()=>void>):Quote<void>{return quote{void (~{fn}())}}
export function run(fn:Quote<()=>void>):Quote<void>{return quote{~{fn}()}}
export function swap(a:Quote<()=>void>,b:Quote<()=>void>):Quote<void>{a=b;return quote{void ~{a}()}}
`,
  );
  const start =
    'import {discard as consume,run,swap} from "@ops" with {type:"macro"};const xs:number[]=[];function append(){return xs.push(2)}';
  f.write(
    "src/main.mts",
    start +
      `
consume(()=>xs.push(1)); consume(append); try { run(()=>{throw Error("expected")}); } catch {xs.push(3)} export const result=xs;`,
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(evaluate(f, "out/main.mjs"), [1, 2, 3]);
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  f.write("src/main.mts", start + "swap(append,append);export const result=xs;");
  ok(f.native("--noEmit"));
  rejected(f.mprog("build", "-p", f.cfg), /native call observation changed/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});

test("a saved callable cannot rebind its original inferred parameter to a same-shaped local declaration on replay", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/types.d.mts", "src/a.mts", "src/b.mts"]));
  f.write("src/types.d.mts", "export {};declare global{interface Packet{n:number}}");
  f.write(
    "src/ops.tmacro",
    `${meta}
let held:Quote<(p:Packet)=>number>|undefined;
export function store(fn:Quote<(p:Packet)=>number>):Quote<number>{held=fn;return quote{0}}
export function replay():Quote<unknown>{if(!held)throw Error("missing");return held}
`,
  );
  f.write(
    "src/a.mts",
    'import {store} from "./ops.tmacro" with {type:"macro"};export const held=store(p=>p.n);',
  );
  const receive =
    'import {replay} from "./ops.tmacro" with {type:"macro"};const callback=replay();export const result=typeof callback==="function"?callback({n:42}):-1;';
  f.write("src/b.mts", receive);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(evaluate(f, "out/b.mjs"), 42);
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  f.write("src/b.mts", "interface Packet{n:number}\n" + receive);
  ok(f.native("--noEmit"));
  const msg = rejected(
    f.mprog("build", "-p", f.cfg),
    /cannot reify this type splice|native declaration bindings|contextual type of parameter/u,
  );
  assert.match(msg, /a\.mts/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});
