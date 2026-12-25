import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const macros = `${meta}
export function run(fn:Quote<()=>void>):Quote<void>{return quote{~{fn}()}}
export function discard(fn:Quote<()=>void>):Quote<void>{return quote{void (~{fn}())}}
export function nested(fn:Quote<()=>void>):Quote<number>{return quote{(void ~{fn}(),42)}}
export function invoke(fn:Quote<(v:number)=>number>):Quote<number>{return quote{~{fn}(41)}}
export function keep<T>(v:Quote<T>):Quote<T>{return v}
export function twice(fn:Quote<()=>void>):Quote<number>{const q=quote{(void ~{fn}(),42)};return quote{keep((~{q},~{q}))}}
`;
const header = 'import {run,discard,nested,invoke,twice} from "./ops.tmacro" with {type:"macro"};';

for (const [name, body, expected] of [
  [
    "inline and explicitly named never",
    `
 function fail():never { throw Error("named") }
 try {run(()=>{throw Error("inline")})} catch(e) {if(e instanceof Error)console.log(e.message)}
 try {run(fail)} catch(e) {if(e instanceof Error)console.log(e.message)}
 console.log(invoke(v => 42 as const))`,
    "inline\nnamed\n42",
  ],
  [
    "discarded number and nested effects",
    `
 const xs:number[]=[];
 function named():number{return xs.push(2)}
 discard(()=>xs.push(1));
 discard(named);
 xs.push(nested(()=>xs.push(3)));
 console.log(xs.join(","));`,
    "1,2,3,42",
  ],
  [
    "retained copies through a residual",
    `
 const xs:number[]=[];
 function named():number{return xs.push(xs.length)}
 console.log(twice(named),xs.join(","));`,
    "42 0,1",
  ],
]) {
  test(`native captured return preserves ${name}`, (t) => {
    const fixture = buildFixture(t, { "ops.tmacro": macros, "main.ts": header + body });
    const result = fixture.build();
    assert.equal(result.status, 0, result.stderr);
    const app = fixture.app();
    assert.equal(app.status, 0, app.stderr);
    assert.equal(app.stdout.trim().replaceAll("\r", ""), expected);
  });
}
for (const [name, body] of [
  ["bare number as void", "run(()=>42)"],
  ["overload", "function f():number;function f(x:number):number;function f(){return 1} discard(f)"],
  ["generic", "function f<T>():number{return 1} discard(f)"],
  ["synthetic union singleton", "declare const f:(()=>1)|(()=>2); discard(f)"],
  ["intersection", "declare const f:(()=>1)&{tag:string}; discard(f)"],
  ["optional parameter", "function f(v?:number){return v??42} discard(f)"],
  ["rest parameter", "function f(...v:number[]){return v.length} discard(f)"],
  ["this parameter", "function f(this:void){return 42} discard(f)"],
  ["different input type", "function f(v:string|number):42{return 42} invoke(f)"],
  ["different export", "forward(()=>42)"],
  ["different module", "elsewhere(()=>42)"],
  ["direct member", "const obj={f(){return 42}};discard(obj.f)"],
  ["non-direct discard", "indirect(()=>42)"],
  ["reassigned formal", "function f(){return 42} swap(f,f)"],
  ["stale token", "function f(){return 42} save(f); save(f)"],
]) {
  test(`captured covariance rejects ${name}`, (t) => {
    const fixture = buildFixture(t, {
      "other.tmacro":
        meta +
        "export function elsewhere(fn:Quote<()=>void>):Quote<void>{return quote{void ~{fn}()}}",
      "ops.tmacro":
        macros +
        `
 import {elsewhere as other} from "./other.tmacro" with {type:"macro"};
 export function forward(fn:Quote<()=>void>):Quote<void>{return discard(fn)}
 export function elsewhere(fn:Quote<()=>void>):Quote<void>{return other(fn)}
 export function indirect(fn:Quote<()=>void>):Quote<number>{return quote{(void (~{fn}(),0),42)}}
 export function swap(a:Quote<()=>void>,b:Quote<()=>void>):Quote<void>{a=b;return quote{void ~{a}()}}
 let held:Quote<()=>void>|undefined;
 export function save(fn:Quote<()=>void>):Quote<void>{if(!held){held=fn;return quote{void 0}}fn=held;return quote{void ~{fn}()}}
 `,
      "main.ts": `import {run,discard,invoke,indirect,swap,save,forward,elsewhere} from "./ops.tmacro" with {type:"macro"};
 ${body};`,
    });
    const result = fixture.build();
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      name === "bare number as void" ? /TS2352.*number.*void/u : /native call observation changed/u,
    );
  });
}
