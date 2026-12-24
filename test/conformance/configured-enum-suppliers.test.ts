import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { type Symbol as NativeSymbol, SymbolFlags } from "typescript/sync";
import { observeScalar } from "../../src/configured-scalar-owners.ts";
import {
  config,
  type DiskProject,
  diskProject,
  inspect,
  ok,
  rejected,
  tree,
} from "../support/configured-project.ts";

const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")));
const macro = 'import {seven} from "./value.tmacro" with {type:"macro"};seven();';
const enumeration = 'enum E{Text="foo",Numeric=17}';
function setup(t: TestContext, author: string, consumer: string) {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts"], { types: ["edition"], typeRoots: ["./author"] }));
  f.write("author/edition/index.d.ts", author);
  f.write("node_modules/@types/edition/index.d.ts", consumer);
  f.write(
    "src/value.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function seven():Quote<number>{return quote {7};}',
  );
  return f;
}
function witness(type: string, value: boolean) {
  return `declare const actual:${type};const exact:${value}=actual;const inhabitant:${type}=${value};`;
}
function detached(f: DiskProject, out: string, usage: string, expected: boolean) {
  const source = f.write(
    "probe.mts",
    `import type {Public} from "./${out}/app.js";` + witness(usage, expected),
  );
  const cfg = f.write("probe.json", {
    compilerOptions: {
      strict: true,
      module: "nodenext",
      lib: ["es2022"],
      types: ["edition"],
      noEmit: true,
    },
    files: [source],
  });
  ok(f.node(tsc, "-p", cfg));
}

for (const [which, slot, body, usage] of [
  [
    "String",
    "E.Text",
    "export type Public<T>=Carrier extends {v:{ambientFlag:true}}?T:false;",
    "Public<true>",
  ],
  [
    "Number",
    "E.Numeric",
    "export type Public={result:Carrier extends {v:{ambientFlag:true}}?true:false};",
    'Public["result"]',
  ],
  [
    "String",
    "E",
    "export type Public<T>=Carrier extends {v:number|{ambientFlag:true}}?T:false;",
    "Public<true>",
  ],
] as const) {
  test(`a structural conditional retains the native boxed supplier for inherited ${slot}`, (t) => {
    const f = setup(
      t,
      `interface ${which}{readonly ambientFlag:true;}`,
      `interface ${which}{readonly ambientFlag:false;}`,
    );
    f.write("src/app.ts", macro + "export type Public=null;");
    ok(f.mprog("build", "-p", f.cfg));
    const prior = tree(f.path("out"));
    const receipt = tree(f.path(".mprog"));
    f.write(
      "src/app.ts",
      macro +
        enumeration +
        `interface Box<T>{v:T} interface Carrier extends Box<${slot}>{}` +
        body +
        witness(usage, true),
    );
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", usage, false);
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
    assert.deepEqual(tree(f.path("out")), prior);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  });
}

test("a direct enum member can use an unchanged native member of a differently augmented wrapper", (t) => {
  const f = setup(
    t,
    "interface String{readonly unrelated:1;}",
    "interface String{readonly unrelated:2;}",
  );
  f.write(
    "src/app.ts",
    macro +
      enumeration +
      "export type Public<T>=E.Text extends {readonly length:number}?T:false;" +
      witness("Public<true>", true),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", "Public<true>", true);
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", "Public<true>", true);
});

test("an inherited enum payload ignores an unrelated scalar's augmentation", (t) => {
  const f = setup(
    t,
    "interface BigInt{readonly unrelated:1;}",
    "interface BigInt{readonly unrelated:2;}",
  );
  f.write(
    "src/app.ts",
    macro +
      enumeration +
      "interface Box<T>{v:T}interface Carrier extends Box<E.Text>{}export type Public={result:Carrier extends {v:{readonly length:number}}?true:false};" +
      witness('Public["result"]', true),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", 'Public["result"]', true);
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", 'Public["result"]', true);
});

test("the same primitive member value does not equate different nominal enum suppliers", (t) => {
  const d = 'declare enum Supplied{Text="foo",Numeric=17}';
  const f = setup(t, d, d);
  f.write(
    "src/app.ts",
    macro +
      "export type Public<T>=Supplied.Text extends {readonly length:number}?T:false;" +
      witness("Public<true>", true),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", "Public<true>", true);
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
});

for (const [result, view] of [
  ["E.Text", 'Public["ambientFlag"]'],
  ["Promise<E.Text>", 'Awaited<Public>["ambientFlag"]'],
] as const) {
  test(`the ordinary exported value ${result} retains its boxed supplier`, (t) => {
    const f = setup(
      t,
      "interface String{readonly ambientFlag:true;}",
      "interface String{readonly ambientFlag:false;}",
    );
    f.write("src/app.ts", macro + "export type Public=null;");
    ok(f.mprog("build", "-p", f.cfg));
    const prior = tree(f.path("out"));
    const receipt = tree(f.path(".mprog"));
    f.write(
      "src/app.ts",
      macro + enumeration + `export type Public=${result};` + witness(view, true),
    );
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", view, false);
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner.*String/u);
    assert.deepEqual(tree(f.path("out")), prior);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  });
}
test("an exported enum member with a shared wrapper ignores an unrelated scalar supplier", (t) => {
  const f = setup(
    t,
    "interface BigInt{readonly unrelated:1;}",
    "interface BigInt{readonly unrelated:2;}",
  );
  const good = 'Awaited<Public> extends "foo"?true:false';
  f.write(
    "src/app.ts",
    macro + enumeration + "export type Public=Promise<E.Text>;" + witness(good, true),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", good, true);
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", good, true);
});

test("a large native enum falls back without dropping its actual primitive suppliers", (t) => {
  const f = setup(
    t,
    "interface String{readonly ambientFlag:true;}",
    "interface String{readonly ambientFlag:false;}",
  );
  const arms = Array.from(
    { length: 35 },
    (_, i) => `K${i}=${i % 2 ? i : JSON.stringify("s" + i)}`,
  ).join(",");
  const usage = "Public<true>";
  f.write(
    "src/app.ts",
    macro +
      `enum E{${arms}}interface Box<T>{v:T}interface Carrier extends Box<E>{}
    export type Public<T>=Carrier extends {v:number|{ambientFlag:true}}?T:false;` +
      witness(usage, true),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", usage, false);
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner.*String/u);
});

test("a singleton enum retains both actual declaration handles, not only its primitive value", (t) => {
  const f = setup(t, "", "");
  const file = f.write("src/app.ts", 'export enum One{Text="foo"}');
  inspect(f, (p) => {
    const e = p.program.getSourceFile(file)?.statements.find(ts.isEnumDeclaration);
    assert.ok(e);
    const en = p.checker.getSymbolAtLocation(e.name);
    const member = p.checker.getSymbolAtLocation(e.members[0].name);
    const wrapper = p.checker.resolveName("String", SymbolFlags.Type);
    assert.ok(en && member && wrapper);
    const owners = new Set<NativeSymbol | undefined>();
    const boxes = new Set<NativeSymbol | undefined>();
    observeScalar(
      p.checker,
      p.checker.getDeclaredTypeOfSymbol(en),
      (s) => owners.add(s),
      (_, s) => boxes.add(s),
      () => assert.fail("the single actual native arm is exact"),
    );
    assert.ok(owners.has(en), "actual enum declaration was not retained");
    assert.ok(owners.has(member), "actual enum member was not retained");
    assert.equal(owners.size, 2);
    assert.ok(boxes.has(wrapper));
    assert.equal(boxes.size, 1);
  });
});

test("a finite enum subset does not expose the wrapper of an absent enum member", (t) => {
  const f = setup(
    t,
    "interface Number{readonly unrelated:1;}",
    "interface Number{readonly unrelated:2;}",
  );
  const usage = 'Public extends "foo"|"bar"?true:false';
  f.write(
    "src/app.ts",
    macro + 'enum E{A="foo",B="bar",Numeric=17}export type Public=E.A|E.B;' + witness(usage, true),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", usage, true);
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", usage, true);
});
