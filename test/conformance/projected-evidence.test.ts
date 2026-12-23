import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const macro = `import type {Quote} from "mprog.ts/meta";
console.log("INIT");
export function row(v:Quote<{x:number}>):Quote<{x:number}> {console.log("ROW");return v;}`;
const record = `const value:{x:number; other:number}={
  x:42,
  // @ts-expect-error the unselected property is not type evidence for x
  other:"bad"
};`;
const box = `class Box {
  get x():number{return 42;}
  unrelated():number{
    // @ts-expect-error this method is neither selected nor called by the getter
    return "bad";
  }
}`;
const run = (body: string) => ({
  "ops.tmacro": macro,
  "main.ts": `import {row} from "./ops.tmacro" with {type:"macro"};\n${body}`,
});

for (const [label, code] of [
  ["member of an annotated record", `${record}\nconsole.log(row({x:value.x}).x);`],
  ["indexed record member", `${record}\nconst key="x"; console.log(row({x:value[key]}).x);`],
  ["shorthand object binding", `${record}\nconst {x}=value; console.log(row({x}).x);`],
  [
    "renamed object binding",
    `${record}\nconst {x: selected}=value; console.log(row({x:selected}).x);`,
  ],
  ["destructured getter", `${box}\nconst {x}=new Box(); console.log(row({x}).x);`],
  [
    "member of a constructed class",
    `${box}\nconst value=new Box();console.log(row({x:value.x}).x);`,
  ],
] as const) {
  test(`native evidence: a selected ${label} does not rely on unrelated suppressed siblings`, (t) => {
    const fixture = buildFixture(t, run(code));
    const built = fixture.build();
    assert.equal(built.status, 0, built.stderr);
    assert.equal(built.stdout.trim(), "INIT\nROW");
    const app = fixture.app();
    assert.equal(app.status, 0, app.stderr);
    assert.equal(app.stdout.trim(), "42");
  });
}
for (const [label, code] of [
  [
    "selected initializer",
    `const value:{x:number;other:number}={
    // @ts-expect-error selected property
    x:"bad",other:0
  }; row({x:value.x});`,
  ],
  [
    "selected indirect getter return",
    `class Box { get x(){return this.helper();} helper():number{
   // @ts-expect-error helper is called
   return "bad";
  }} const b=new Box();row({x:b.x});`,
  ],
  ["whole record after a selected read", `${record}\nrow({x:value.x}); row(value);`],
  ["whole record after a selected binding", `${record}\nconst {x}=value;row({x});row(value);`],
  [
    "selected binding initializer",
    `const value:{x:number;other:number}={
    // @ts-expect-error selected initializer
    x:"wrong", other:0
  }; const {x:selected}=value;row({x:selected});`,
  ],
  [
    "suppressed binding annotation",
    `const value={x:"wrong"};
    // @ts-expect-error selected declaration
    const {x: selected}:{x:number}=value;row({x:selected});`,
  ],
  [
    "suppressed binding default",
    `const value:{x?:number}={};
    // @ts-expect-error selected default
    const fallback:number="wrong";
    const {x: selected=fallback}=value;row({x:selected});`,
  ],
  ["whole class after a selected read", `${box}\nconst b=new Box();row({x:b.x});row(b);`],
] as const) {
  test(`native evidence: ${label} is still checked before initialization`, (t) => {
    const built = buildFixture(t, run(code)).build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, /error TS2322/u);
    assert.doesNotMatch(built.stdout, /INIT|ROW/u);
  });
}
