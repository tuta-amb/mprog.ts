import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const normal = (statement: string, decl = "var n=10;") =>
  `(()=>{${decl}let middle;try{throw 20}catch(n){${statement};middle=n;}return [middle,n];})()`;

test("generated catch/var writes and function hoisting agree with native TS and ECMAScript", (t) => {
  const cases = [
    [normal("var n=30"), [30, 10]],
    [normal("for(var n of [30]){}"), [30, 10]],
    [normal("for(var n in [30]){}", 'var n="root";'), ["0", "root"]],
    [normal("var {n}={n:30}"), [30, 10]],
    [normal("var [n]=[30]"), [30, 10]],
    [normal("var n=30", ""), [30, null]],
    [normal("var n:number"), [20, 10]],
    [normal("var other=30"), [20, 10]],
    [normal("(function(){var n=30;return n;})()"), [20, 10]],
    [
      `(()=>{var n=10;const out:unknown[]=[n];try{throw 20}catch(n){
      try{throw 21}catch(n){var n=30;out.push(n)}out.push(n)
    }return [...out,n]})()`,
      [10, 30, 20, 10],
    ],
    [
      `(()=>{var n=10;const out:unknown[]=[];try{throw 20}catch(n){
      try{throw 21}catch(other){var n=30;out.push(other,n)}out.push(n)
    }return [...out,n]})()`,
      [21, 30, 30, 10],
    ],
    [
      `(()=>{var n=10;const out:unknown[]=[];try{throw 20}catch(n){var n=30;out.push(n)}
      try{throw 40}catch(n){var n=50;out.push(n)}return [...out,n]})()`,
      [30, 50, 10],
    ],
  ] as const;
  const body = cases.map(([expr]) => expr).join(",");
  const app = buildFixture(t, {
    "main.ts": `import {make} from "./m.tmacro" with {type:"macro"};console.log(JSON.stringify([[${body}],make()]));`,
    "m.tmacro": `import type {Quote} from "mprog.ts/meta";export function make():Quote<unknown>{
      const piece=quote{[${body}]};return quote{[~{piece},~{piece}]};}`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  const [native, expanded] = JSON.parse(ran.stdout);
  assert.deepEqual(
    native,
    cases.map(([, v]) => v),
  );
  assert.deepEqual(expanded, [native, native]);
});

test("a paired var and catch have separate identities even when JS needs one emitted spelling", (t) => {
  const source = `import type {Quote} from "mprog.ts/meta";
    export function make():Quote<unknown>{
      let saved:Quote<number>|undefined;function keep(q:Quote<number>){saved=q;return q}
      function take(){if(!saved)throw Error();return saved;}
      return quote{(()=>{var n=10;const before=~{keep(quote{n})};try{throw 20}catch(n){
        var n=30;return ~{take()};
      }})()};}`;
  const app = buildFixture(t, {
    "main.ts": 'import {make} from "./m.tmacro" with {type:"macro"}; console.log(make());',
    "m.tmacro": source,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /m\.tmacro:\d+:\d+:.*[Bb]inding 'n'/);
});

test("an unrelated catch stays renameable and native parameter-property keys survive a catch pair", (t) => {
  const ctor = `new(class{seen:unknown[];constructor(public n:number){const data:unknown[]=[n];
    try{throw 20}catch(n){var n=30;data.push(n)}data.push(n);this.seen=data}})(10)`;
  const app = buildFixture(t, {
    "main.ts": `import{unpaired,pinned,input}from "./m.tmacro" with {type:"macro"};
      const n=41;console.log(JSON.stringify([unpaired(),${ctor},pinned(),input(n)]));`,
    "m.tmacro": `import type{Quote}from "mprog.ts/meta";
      export function pinned():Quote<unknown>{return quote{${ctor}}}
      export function input(operand:Quote<number>):Quote<number>{return quote{(()=>{
        var n=10;try{throw 20}catch(n){var n=30;return ~{operand}}
      })()}}
      export function unpaired():Quote<unknown>{
        let saved:Quote<number>|undefined;function keep(v:Quote<number>){saved=v;return v}
        function take(){if(!saved)throw Error();return saved}
        return quote{(()=>{var n=10;const k=~{keep(quote{n})};try{throw 20}catch(n){var other=30;return ~{take()}}})()}
      }`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  const [unpaired, native, expanded, input] = JSON.parse(ran.stdout);
  assert.equal(unpaired, 10);
  assert.deepEqual(native, { n: 10, seen: [10, 30, 10] });
  assert.deepEqual(expanded, native);
  assert.equal(input, 41);
});
