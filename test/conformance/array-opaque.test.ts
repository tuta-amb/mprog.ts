import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const owners = {
  "a.ts": `export class Packet {kind:"a"="a";private a=1}`,
  "b.ts": `export class Packet {kind:"b"="b";private b=2}`,
};
const imports = `import {Packet as A} from "./a.ts";import {Packet as B} from "./b.ts";
import {stash,replay} from "./ops.tmacro" with {type:"macro"};`;
const saved = `import type {Quote} from "mprog.ts/meta";
let held:Quote<unknown>|undefined;
export function stash(v:Quote<unknown>):Quote<number>{held=v;return quote{7}}
export function replay():Quote<unknown>{if(!held)throw Error("empty");return held}`;

// Native typeToString prints both constructions as {v:Packet}[] even
// though their actual property types belong to different private classes.
// The identifier x and copied object declaration both keep their identity.
test("same-display anonymous array elements do not conceal a different nominal owner", (t) => {
  const app = buildFixture(t, {
    ...owners,
    "ops.tmacro": saved,
    "main.ts": `${imports}
let x:A|B=Math.random()>0?new A():new B();
if(x.kind==="a"){console.log(stash([{v:x}]))}else{console.log(replay())}`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /main\.ts:4:\d+: Captured array construction changed when moved/u);
});

test("an authored type query retains its selected native type even within a copied structural alias", (t) => {
  const app = buildFixture(t, {
    ...owners,
    "ops.tmacro": saved,
    "main.ts": `${imports}
let x:A|B=Math.random()>0?new A():new B();
if(x.kind==="a"){console.log(stash(()=>{type Alias={v:typeof x};const a={v:x} as Alias;[a]}))}else{console.log(replay())}`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /main\.ts:4:\d+: Captured .*type query.*changed when moved/iu);
});

test("a saved native owner and closed record array remain valid", (t) => {
  const app = buildFixture(t, {
    ...owners,
    "ops.tmacro": `${saved}
export function id(v:Quote<unknown>):Quote<unknown>{return v}`,
    "main.ts": `${imports.replace("stash,replay", "stash,replay,id")}
let x:A|B=new A();if(x.kind==="a"){
 console.log(stash([{v:x}]));console.log((replay() as {v:A}[])[0]?.v.kind);
 console.log((id([{n:2}]) as {n:number}[])[0]?.n, (id([{}]) as object[]).length);
}`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "7\na\n2 1");
  assert.doesNotMatch(readFileSync(join(app.root, "dist/main.js"), "utf8"), /arrayPeer/u);
});

test("genuine inline and named callable arrays preserve their native evidence", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `import type {Quote} from "mprog.ts/meta";export function id(v:Quote<unknown>):Quote<unknown>{return v}`,
    "main.ts": `import {id} from "./ops.tmacro" with {type:"macro"};
const outside=()=>8;function declared(){return 9}
class Nominal{private brand=0;kind="nominal"}
const nominal=()=>new Nominal();
{
 console.log((id([()=>3]) as (()=>number)[])[0]?.(), (id([{fn:()=>4}]) as {fn:()=>number}[])[0]?.fn());
 console.log((id([outside,declared]) as (()=>number)[]).map(f=>f()).join(" "));
 console.log((id([nominal]) as (()=>Nominal)[])[0]?.().kind);
 const local=(n:number)=>n+10;function localNamed(n:number){return n+12}
 console.log((id([local,localNamed]) as ((n:number)=>number)[]).map(f=>f(0)).join(" "));
}`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "3 4\n8 9\nnominal\n10 12");
  assert.doesNotMatch(readFileSync(join(app.root, "dist/main.js"), "utf8"), /arrayPeer/u);
});

test("scoped generic record arrays and copied aliases retain authentic evidence", (t) => {
  const app = buildFixture(t, {
    ...owners,
    "ops.tmacro": `import type {Quote} from "mprog.ts/meta";
export function id(v:Quote<unknown>):Quote<unknown>{return v}
export function drop(v:Quote<unknown>):Quote<number>{return quote{11}}`,
    "main.ts": `${imports.replace("stash,replay", "id,drop")}
let x:A|B=new A();if(x.kind==="a"){
 const a=id(<T,>(v:T)=>[{v}]) as <T>(v:T)=>{v:T}[];
 const b=id(<T,>(v:T)=>[{inner:{v}}]) as <T>(v:T)=>{inner:{v:T}}[];
 const c=id(<T,>(v:T)=>{return [{v}]}) as <T>(v:T)=>{v:T}[];
 const d=id(()=>{type Alias={v:typeof x};const a={v:x} as Alias;return [a].length}) as ()=>number;
 console.log(a(5)[0]?.v,b(6)[0]?.inner.v,c(7)[0]?.v,d());
 console.log(drop(<T,>(v:T)=>[{method(){return v}}]));
}`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "5 6 7 1\n11");
  assert.doesNotMatch(readFileSync(join(app.root, "dist/main.js"), "utf8"), /arrayPeer/u);
});

test("an ambiguous saved array fails before a residual macro or output replacement", (t) => {
  const app = buildFixture(t, {
    ...owners,
    "ops.tmacro": `${saved}
export function trip():Quote<number>{console.error("ARRAY_PROOF_TRIP");throw Error("ARRAY_PROOF_TRIP")}
export function replayWithResidual():Quote<unknown>{const current=held;if(!current)throw Error("empty");return quote{[~{current},trip()]}}`,
    "main.ts": `${imports}\nconsole.log(stash([{n:1}]));`,
  });
  const before = app.build();
  assert.equal(before.status, 0, before.stderr);
  const output = join(app.root, "dist/main.js");
  const bytes = readFileSync(output);
  writeFileSync(
    join(app.root, "main.ts"),
    `${imports.replace("stash,replay", "stash,replayWithResidual")}
let x:A|B=Math.random()>0?new A():new B();
if(x.kind==="a"){console.log(stash([{v:x}]))}else{console.log(replayWithResidual())}`,
  );
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /Captured array construction changed when moved/u);
  assert.doesNotMatch(built.stderr + built.stdout, /ARRAY_PROOF_TRIP/u);
  assert.deepEqual(readFileSync(output), bytes);
});

test("a named callable array does not conceal a changed nominal return owner", (t) => {
  const app = buildFixture(t, {
    ...owners,
    "ops.tmacro": saved,
    "main.ts": `${imports}
let x:A|B=Math.random()>0?new A():new B();
if(x.kind==="a"){console.log(stash(()=>{const state=x;function read(){return state};[read]}))}else{console.log(replay())}`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /Captured array construction changed when moved/u);
});

test("adjacent statements without semicolons keep half-open private array bounds", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": `import type {Quote} from "mprog.ts/meta";export function id(v:Quote<unknown>):Quote<unknown>{return v}`,
    "main.ts": `import {id} from "./ops.tmacro" with {type:"macro"};class Packet{private x=0};const packet=new Packet();
const fn=id(()=>{const first=[{v:packet}]
const second=[1]
return first.length+second.length}) as ()=>number;console.log(fn());`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "2");
});
