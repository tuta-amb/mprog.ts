import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const macros = `import type { Quote } from "mprog.ts/meta";
console.log("initialized");
export function row(v: Quote<{x: number}>): Quote<{x: number}> {
  console.log("row entered"); return v;
}
export function drop(v: Quote<{x: number}>): Quote<number> {
  console.log("drop entered"); return quote { 1 };
}
export function empty<T>(): Quote<T[]> {
  console.log("empty entered"); return quote { [] };
}`;
function project(body: string, files: Record<string, string> = {}) {
  return {
    "ops.tmacro": macros,
    "main.ts": `import { row, drop, empty } from "./ops.tmacro" with {type:"macro"};\n${body}`,
    ...files,
  };
}
const broken = "// @ts-ignore\ntype Bad = {x: Missing};";
const value = "const val: Bad = {x:'oops'};";
const imported = {
  "model.ts": "// @ts-expect-error\nexport type Broken = {x: Missing};",
  "aliases.ts": 'export type { Broken as Shape } from "./model.js";',
};
const alias = 'import type { Shape as Bad } from "./aliases.js";';

for (const [label, files, diagnostic] of [
  ["local member", project(`${broken}\n${value}\nrow(val);`), /main\.ts\(3,16\): error TS2304/u],
  [
    "imported alias",
    project(`${alias}\n${value}\nrow(val);`, imported),
    /model\.ts\(2,26\): error TS2304/u,
  ],
  [
    "discarded child after a valid call",
    project(`${broken}\n${value}\nrow({x: 1}); drop(row(val));`),
    /TS2304/u,
  ],
  ["transitive shorthand", project(`${broken}\n${value}\nconst x = val.x; row({x});`), /TS2304/u],
  [
    "suppressed initializer",
    project("// @ts-ignore\nconst val: {x:number} = {x:'oops'};\nrow(val);"),
    /TS2322/u,
  ],
  [
    "an unresolved import behind a shorthand",
    project("// @ts-ignore\nimport {x} from './missing.js';\nrow({x});"),
    /TS2307/u,
  ],
  [
    "recovery inferred from an enclosing context",
    project("// @ts-ignore\ntype Bad = Missing;\nconst result: Bad[] = empty();"),
    /TS2304|error-recovery/u,
  ],
  ["explicit result argument", project(`${alias}\nempty<Bad>();`, imported), /TS2304/u],
  [
    "contextually inferred result",
    project(`${alias}\nconst result: Bad[] = empty();`, imported),
    /TS2304/u,
  ],
] as const) {
  test(`native preflight rejects ${label} before any user code runs`, (t) => {
    const built = buildFixture(t, files).build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, diagnostic);
    assert.doesNotMatch(built.stdout, /initialized|entered/u);
  });
}

// The inline receipt helper intentionally receives an already preflighted
// application. Native recovery can supply a callable signature for all four
// invalid calls below, and the inline argument itself is assignable. Neither
// that fact nor a suppressed diagnostic permits the macro module to run.
for (const [label, call, diagnostic] of [
  ["missing required argument", "two(()=>1)", /TS2554/u],
  ["wrong sibling operand", 'two(()=>1,"bad")', /TS2345/u],
  ["invalid explicit constraint", "constrained<string>(()=>1)", /TS2344/u],
  ["extra application operand", "one(()=>1,42)", /TS2554/u],
] as const) {
  for (const [mode, body, directive] of [
    ["discarded", "return quote{0}", "// @ts-ignore deliberate"],
    ["retained", "return quote{~{fn}()}", "// @ts-expect-error deliberate"],
  ] as const) {
    test(`native preflight rejects ${label} even with a ${mode} inline callback`, (t) => {
      const entered = 'console.log("CALLBACK_ENTERED");';
      const app = buildFixture(t, {
        "ops.tmacro": `import type {Quote} from "mprog.ts/meta";
console.log("CALLBACK_INITIALIZED");
export function two(fn:Quote<()=>number>,tag:number):Quote<number>{${entered}${body}}
export function constrained<T extends number>(fn:Quote<()=>number>):Quote<number>{${entered}${body}}
export function one(fn:Quote<()=>number>):Quote<number>{${entered}${body}}`,
        "main.ts":
          'import {two,constrained,one} from "./ops.tmacro" with {type:"macro"};\n' +
          `${directive}\nconsole.log(${call});`,
      });
      const built = app.build();
      assert.equal(built.status, 1, built.stdout);
      assert.match(built.stderr, diagnostic);
      assert.doesNotMatch(built.stdout + built.stderr, /CALLBACK_INITIALIZED|CALLBACK_ENTERED/u);
    });
  }
}

test("unrelated suppressions in both files and an intentional any preserve valid syntax", (t) => {
  const app = buildFixture(
    t,
    project(
      `${alias}
    // @ts-expect-error independent sibling
    const invalid: number = 'oops', val: Bad = {x: 42};
    const get = () => {
      // @ts-expect-error independent statement
      const unused: number = 'oops';
      return val;
    };
    console.log(row(get()).x, row({x: 7 as any}).x);`,
      {
        ...imported,
        "model.ts": `${broken}\nexport type Broken = {x: number};`,
      },
    ),
  );
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(built.stdout.trim().split(/\r?\n/u), [
    "initialized",
    "row entered",
    "row entered",
  ]);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "42 7");
});

const selectedExports = {
  "data.ts": `export const current: {x: number} = {x: 42};
  // @ts-expect-error suppressed initializer, not an intentional any
  export const old: {x: number} = {x: "oops"};`,
  "model.ts": 'export {current, old as selected} from "./data.js";',
};

for (const [label, key, setup] of [
  ["literal", '"selected"', ""],
  ["const key", "key", 'const key = "selected";'],
  ["finite native union", "key", 'const key = Math.random() > 0.5 ? "current" : "selected";'],
] as const) {
  test(`native preflight follows the bound export of an indexed syntax operand: ${label}`, (t) => {
    const app = buildFixture(
      t,
      project(
        `import * as model from "./model.js"; ${setup}
      console.log(row(model[${key}]).x);`,
        selectedExports,
      ),
    );
    const built = app.build();
    assert.equal(
      built.status,
      1,
      `refused to publish a number that is really a string: ${built.stdout}`,
    );
    assert.match(built.stderr, /data\.ts\(3,\d+\): error TS2322/u);
    assert.doesNotMatch(built.stdout, /initialized|entered/u);
  });
}

test("valid dot, literal and finite computed selections do not depend on unrelated suppressed exports", (t) => {
  const app = buildFixture(
    t,
    project(
      `import * as model from "./model.js"; const key="current";
    console.log(row(model.current).x, row(model["current"]).x, row(model[key]).x);`,
      selectedExports,
    ),
  );
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.stdout.match(/row entered/gu)?.length, 3);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "42 42 42");
});
