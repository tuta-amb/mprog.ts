import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../src/compiler.ts";
import { makeShim } from "../src/compiler-shim.ts";
import type { PreparedMacroModule, ReflectedType } from "../src/compiler-types.ts";

const def = `
 import type { Quote } from "mprog.ts/meta";
 type Primitive = string | number | boolean;
 export function add(n:number, delta: number = 1): Quote<number> { throw 0; }
 export function fields<T>(): Quote<string> { throw 0; }
 export function id<T>(x:T): Quote<T> { throw 0; }
 export function check<T>(): Quote<(x:unknown)=>asserts x is T> { throw 0; }
`;
const source = (s: string) =>
  'import {add as plus, fields, id, check} from "./m.tmacro" with {type:"macro"};\n' + s;
function prepare(_file: string, d: string): PreparedMacroModule {
  return {
    ...makeShim(d),
    invoke(name, args, types) {
      if (name === "add") {
        return String(Number(args[0]) + Number(args[1] ?? 1));
      }
      if (name === "fields") {
        return JSON.stringify(types.T.fields.map((f) => [f.name, f.kind].join(":")).join(","));
      }
      if (name === "id") {
        return JSON.stringify(args[0]);
      }
      if (name === "check") {
        return `(x:unknown): asserts x is ${types.T.syntax} => { if(typeof x !== "number") throw Error(); }`;
      }
      throw new Error(name);
    },
  };
}
const build = (s: string, extra: Record<string, string> = {}) =>
  compileProject({
    entry: "main.ts",
    files: { "main.ts": source(s), "m.tmacro": def, ...extra },
    prepareModule: prepare,
  });
test("shims unwrap output, preserve type declarations, mark initialized arguments optional", () => {
  const sig = makeShim(def);
  assert.deepEqual(sig.typeParams.fields, ["T"]);
  assert.match(sig.shim, /delta\?\s*:/);
  assert.doesNotMatch(sig.shim, /throw|Reflect\.Quote/);
});
test("multi-file nesting, arithmetic constants, renamed imports, lexical shadowing and erasure", async () => {
  const r = await build(
    'import {bump} from "./other.ts"; export const value=plus(plus((1+1))); export {bump}; function f(plus:(n:number)=>number){return plus(2)}',
    { "other.ts": source("const two=2; export const bump=plus(two);") },
  );
  assert.deepEqual(Object.keys(r.js).sort(), ["main.js", "other.js"]);
  assert.doesNotMatch(r.js["main.js"], /tmacro|with\s*\{/);
  assert.match(r.js["main.js"], /other\.js/);
  assert.match(r.js["main.js"], /plus\(2\)/);
  assert.match(r.js["main.js"], /value\s*=\s*\(?4/);
  assert.match(r.js["other.js"], /bump\s*=\s*\(?3/);
});
test("reflection uses instantiated fields for generic interfaces and argument inference", async () => {
  const r = await build(
    'interface Box<T>{value:T; active:boolean} export const desc=fields<Box<number>>(); export const literal=id("hello")',
  );
  assert.match(r.js["main.js"], /value:number,active:boolean/);
  assert.match(r.js["main.js"], /"hello"/);
});
test("assertion functions automatically narrow in caller and final generated program", async () => {
  const r = await build(
    "const verify = check<number>(); export function f(x:unknown) { verify(x); return x.toFixed() }",
  );
  assert.match(r.expanded["main.ts"], /asserts x is number/);
});
test("reject wrong arguments, even when the macro would produce valid output", async () => {
  await assert.rejects(build('export const n=plus("bad")'), /2345/);
});
test("reject erased side effects, mutable identifiers, const TDZ, escaped macro aliases", async () => {
  for (const [body, error] of [
    ["declare function eff(): 3; export const n=plus(eff())", /constant/i],
    ["let p=2; export const n=plus(p)", /constant/i],
    ["export const n=plus(p); const p=2;", /2448|2454|constant/i],
    ["const escaped={plus};", /direct/i],
  ] as const) {
    await assert.rejects(build(body), error);
  }
});
test("generated expressions must satisfy the macro's declared type even in an unused variable", async () => {
  await assert.rejects(
    compileProject({
      entry: "main.ts",
      files: { "main.ts": source("const untouched=plus(2);"), "m.tmacro": def },
      prepareModule: (_f, d) => ({ ...makeShim(d), invoke: () => '"wrong"' }),
    }),
    /number|2322|1360/,
  );
});
test("recursive types terminate and union/literal metadata is accessible", async () => {
  let seen: ReflectedType | undefined;
  let results: string[] = [];
  await compileProject({
    entry: "main.ts",
    files: {
      "m.tmacro": def,
      "main.ts": source('interface Tree {next: Tree; leaf: "yes" | 3;} fields<Tree>();'),
    },
    prepareModule: (_f, d) => ({
      ...makeShim(d),
      invoke: (_n, _a, t) => {
        seen = t.T;
        const [next, leaf] = seen.fields;
        assert.equal(next.type, seen);
        results = leaf.type.members.map((x) => String(x.value)).sort();
        return '""';
      },
    }),
  });
  assert.ok(seen);
  assert.deepEqual(results, ["3", "yes"]);
});
test("generated macro calls expand again, cycles and budget exhaustion are explicit", async () => {
  const go = (emit: (n: number) => string, maxRounds = 32) =>
    compileProject({
      entry: "main.ts",
      files: { "main.ts": source("export const n=plus(3)"), "m.tmacro": def },
      maxRounds,
      prepareModule: (_f, d) => ({ ...makeShim(d), invoke: (_n, args) => emit(Number(args[0])) }),
    });
  const r = await go((n) => (n > 0 ? `plus(${n - 1})` : "42"));
  assert.match(r.js["main.js"], /42/);
  // Equal generated source does not prove a cycle: builders can be stateful.
  let repeated = false;
  const finite = await go((n) => {
    if (repeated) {
      return "42";
    }
    repeated = true;
    return `plus(${n})`;
  }, 3);
  assert.match(finite.js["main.js"], /42/);
  await assert.rejects(
    go((n) => `plus(${n})`, 3),
    /cycle|recursive|budget|round/i,
  );
  await assert.rejects(
    go((n) => `plus(${n + 1})`, 3),
    /budget|round/i,
  );
});
test("runtime dynamic import and re-export of macro-only modules are diagnosed before emit", async () => {
  for (const call of [
    'export const leak=()=>import("./m.tmacro");',
    'export {add as leaked} from "./m.tmacro";',
  ]) {
    await assert.rejects(
      compileProject({
        entry: "main.ts",
        files: { "main.ts": call, "m.tmacro": def },
        prepareModule: prepare,
      }),
      /macro-only|compile-time module|macro module.*runtime/i,
    );
  }
});
test("invalid input keys and collisions with generated shims are rejected", async () => {
  const variants: Record<string, string>[] = [
    { "main.ts": "", "../escape.ts": "" },
    { "main.ts": "", "m.d.tmacro.ts": "", "m.tmacro": def },
  ];
  for (const files of variants) {
    await assert.rejects(
      compileProject({ entry: "main.ts", files, prepareModule: prepare }),
      /project-relative|collides/,
    );
  }
});
test("unused macro modules are not prepared, and ordinary imports survive installation", async () => {
  let prepared = 0;
  const r = await compileProject({
    entry: "main.ts",
    files: {
      "main.ts": 'import {x} from "./x.ts"; export {x};',
      "x.ts": "export const x=0",
      "unused.tmacro": "this need not parse",
    },
    prepareModule: () => {
      prepared++;
      throw new Error("unexpected");
    },
  });
  assert.equal(prepared, 0);
  assert.deepEqual(Object.keys(r.js).sort(), ["main.js", "x.js"]);
});
