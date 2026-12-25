import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  config,
  type DiskProject,
  diskProject,
  ok,
  rejected,
  tree,
} from "../support/configured-project.ts";

const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")));
const macro = 'import {seven} from "./seven.tmacro" with {type:"macro"};seven();';
const types = ["edition", "common"];

function fixture(t: TestContext, author: string, ordinary: string, common = "") {
  const f = diskProject(t);
  f.write(
    "src/seven.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function seven():Quote<number>{return quote{7};}',
  );
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types, typeRoots: ["./author", "./node_modules/@types"] }),
  );
  f.write("author/edition/index.d.ts", author);
  f.write("node_modules/@types/edition/index.d.ts", ordinary);
  f.write("node_modules/@types/common/index.d.ts", common);
  return f;
}

function detached(f: DiskProject, out: string, proof: string) {
  const probe = f.write("consumer.mts", `import type * as P from "./${out}/app.js";${proof}`);
  const cfg = f.write("consumer.json", {
    compilerOptions: { strict: true, noEmit: true, module: "nodenext", lib: ["es2022"], types },
    files: [probe],
  });
  ok(f.node(tsc, "-p", cfg));
}
function proof(name: string, value: string) {
  return `declare const actual:${name};const expected:${value}=actual;const inhabitant:${name}=${value};`;
}

function nativePair(f: DiskProject, body: string, producer: string, consumer: string) {
  f.write("src/app.ts", macro + body + producer);
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", consumer);
}

const shared = "interface Shared<T>{readonly ambientFlag:T}";
const yes = "interface String{readonly ambientFlag:true}";
const no = "interface String{readonly ambientFlag:false}";

test("a direct closed conditional cannot publish a different native literal through an inherited enum payload", (t) => {
  const f = fixture(t, yes, no);
  f.write("src/decoy.ts", "export type Public=string extends string?1:2;");
  f.write(
    "tsconfig.json",
    config(["src/decoy.ts", "src/app.ts"], {
      types,
      typeRoots: ["./author", "./node_modules/@types"],
    }),
  );
  f.write("src/app.ts", `${macro}export type Public=7;`);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  const body = `
    enum E { Text="foo", Numeric=17 }
    interface Base<T>{v:T}
    interface Carrier extends Base<E.Text>{}
    export type Public=Carrier extends {v:{ambientFlag:true}}?1:2;
  `;
  nativePair(f, body, proof("Public", "1"), proof("P.Public", "2"));
  const message = rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
  assert.match(message, /app\.ts: the native closed conditional Public/u);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});

test("closed numeric, boolean, and bigint results survive unrelated boxed amendments and inherited forwarding", (t) => {
  const f = fixture(
    t,
    "interface String{authorOnly:true}",
    "interface String{ordinaryOnly:false}",
    `${shared}interface String extends Shared<true>{}`,
  );
  const body = `
    interface Base<T>{v:T}
    interface Relay<T> extends Base<T>{}
    interface Carrier extends Relay<"foo">{}
    export type Numeric=("foo" extends {ambientFlag:true}?7:9);
    export type Boolean=Carrier extends {v:{ambientFlag:true}}?true:false;
    export type Bigint=Carrier extends {v:{ambientFlag:true}}?42n:13n;
  `;
  const check = (ns: string) =>
    `declare const actual:[${ns}Numeric,${ns}Boolean,${ns}Bigint];const expected:[7,true,42n]=actual;const inhabitant:typeof actual=[7,true,42n];`;
  nativePair(f, body, check(""), check("P."));
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", check("P."));
});

test("closed structural predicate signatures are not separately exposed values", (t) => {
  const f = fixture(t, "interface String{authorOnly:true}", "interface String{ordinaryOnly:false}");
  const body = `
    export type Left={v:"foo"} extends {v:{readonly length:number}}?1:2;
    export type Right={v:7} extends {v:"foo"}?1:2;
    export type Nested={v:{arg:"foo"}} extends {v:{arg:{length:number}}}?1:2;
    export type Fn=((v:"foo")=>number) extends ((v:"foo")=>number)?1:2;
    export type Indexed={[k:string]:"foo"} extends {[k:string]:{length:number}}?1:2;
  `;
  const check = (ns: string) =>
    `declare const actual:[${ns}Left,${ns}Right,${ns}Nested,${ns}Fn,${ns}Indexed];const expected:[1,2,1,1,1]=actual;const inhabitant:typeof actual=[1,2,1,1,1];`;
  nativePair(f, body, check(""), check("P."));
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", check("P."));
});

test("an inline predicate result proof keeps actual differences, named references, branches and other public values", (t) => {
  const f = fixture(t, `${yes}type AmbientLength=number;`, `${no}type AmbientLength=number;`);
  f.write("src/app.ts", `${macro}export type Initial=7;`);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  const condition = '{v:"foo"} extends {v:{readonly length:number}}';
  nativePair(
    f,
    'export type Public={v:"foo"} extends {v:{ambientFlag:true}}?1:2;',
    proof("Public", "1"),
    proof("P.Public", "2"),
  );
  rejected(f.mprog("build", "-p", f.cfg), /native closed conditional Public.*owners/u);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);

  for (const [body, producer, consumer, value = "1"] of [
    [`export type Public=${condition}?1:2;export type Other={v:"foo"};`, "Public", "P.Public"],
    [`export type Public=${condition}?"chosen":"other";`, "Public", "P.Public", '"chosen"'],
    [
      'export type Public={v:"foo"} extends {v:{readonly length:AmbientLength}}?1:2;',
      "Public",
      "P.Public",
    ],
    [`export type Public=string extends string?(${condition}?1:2):3;`, "Public", "P.Public"],
    [
      `export type Public=${condition}?{result:1}:{result:2};`,
      'Public["result"]',
      'P.Public["result"]',
    ],
    [
      'export type Public<T={v:"foo"}>=T extends {v:{readonly length:number}}?1:2;',
      "Public",
      "P.Public",
    ],
  ] as const) {
    nativePair(f, body, proof(producer, value), proof(consumer, value));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
    assert.deepEqual(tree(f.path("out")), before);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  }
});

test("a canonical string result and an unchanged non-distributive keyof outcome need no unrelated predicate owners", (t) => {
  const f = fixture(
    t,
    "interface Number{authorOnly:true}",
    "interface Number{ordinaryOnly:false}",
    `${shared}interface Number extends Shared<true>{}`,
  );
  // String itself is also a supplier of a string result. Keep that separate
  // from the keyof case below so this test never excuses a changed result owner.
  nativePair(
    f,
    'export type Public=7 extends {ambientFlag:true}?"ok":"no";',
    proof("Public", '"ok"'),
    proof("P.Public", '"ok"'),
  );
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", proof("P.Public", '"ok"'));
  f.write("author/edition/index.d.ts", "interface String{ambientKey:true}");
  f.write("node_modules/@types/edition/index.d.ts", "interface String{ordinaryKey:true}");
  f.write("node_modules/@types/common/index.d.ts", "");
  nativePair(
    f,
    'export type Public=("ambientKey"|"missing") extends keyof string?1:2;',
    proof("Public", "2"),
    proof("P.Public", "2"),
  );
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", proof("P.Public", "2"));
});

test("a matched closed literal does not excuse another exported key set or its own result supplier", (t) => {
  const f = fixture(t, "interface String{ambientFlag:true;authorOnly:true}", no);
  f.write("src/app.ts", `${macro}export type Initial=7;`);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  for (const body of [
    'export type Stable="foo" extends string?1:2;export type Separate=keyof string;',
    'export type Stable=7 extends number?"chosen":"other";',
  ]) {
    const value = body.includes("Separate") ? "1" : '"chosen"';
    nativePair(f, body, proof("Stable", value), proof("P.Stable", value));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
    assert.deepEqual(tree(f.path("out")), before);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  }
});

test("a matching literal result does not erase the physical owner of a named branch", (t) => {
  const f = fixture(t, "type AmbientChosen=1;", "type AmbientChosen=1;");
  nativePair(
    f,
    "export type Public=string extends string?AmbientChosen:2;",
    proof("Public", "1"),
    proof("P.Public", "1"),
  );
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner.*AmbientChosen/u);
});

test("a forwarded conditional still needs its own finite-key and inherited comparison proofs", (t) => {
  const f = fixture(t, yes, no);
  const body = 'type Checked="ambientFlag" extends keyof string?1:2;export type Public=Checked;';
  nativePair(f, body, proof("Public", "1"), proof("P.Public", "1"));
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", proof("P.Public", "1"));
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  f.write("node_modules/@types/edition/index.d.ts", "interface String{other:true}");
  nativePair(f, body, proof("Public", "1"), proof("P.Public", "2"));
  rejected(f.mprog("build", "-p", f.cfg), /native keyof owner changed membership/u);
  nativePair(
    f,
    `interface Base<T>{v:T} interface Carrier extends Base<"foo">{}
     type Checked=Carrier extends {v:{ambientFlag:true}}?1:2;export type Public=Checked;`,
    proof("Public", "1"),
    proof("P.Public", "2"),
  );
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});

test("open, nominal, nonliteral, nonfinite, and indirect conditional results keep ordinary proof", (t) => {
  const f = fixture(
    t,
    "interface String{authorOnly:true}",
    "interface String{ordinaryOnly:false}",
    `${shared}interface String extends Shared<true>{}`,
  );
  for (const [body, sourcePublic, detachedPublic, value = "1"] of [
    ['export type Public<T="foo">=T extends {ambientFlag:true}?1:2;', "Public", "P.Public"],
    [
      'export type Public="foo" extends {ambientFlag:true}?{chosen:1}:{chosen:2};',
      'Public["chosen"]',
      'P.Public["chosen"]',
    ],
    [
      'type Hidden="foo" extends {ambientFlag:true}?1:2;export type {Hidden as Public};',
      "Hidden",
      "P.Public",
    ],
    [
      'export type Public="foo" extends {ambientFlag:true}?1:2;export const Public=7;',
      "Public",
      "P.Public",
    ],
    [
      'enum E{One=1,Two=2};export type Public="foo" extends {ambientFlag:true}?E.One:E.Two;',
      "Public",
      "P.Public",
    ],
    ['export type Public="foo" extends {ambientFlag:true}?1e999:0;', "Public", "P.Public", "1e999"],
  ] as const) {
    nativePair(f, body, proof(sourcePublic, value), proof(detachedPublic, value));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
  }
});
