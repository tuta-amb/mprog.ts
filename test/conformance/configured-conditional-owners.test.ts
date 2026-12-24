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
const macro =
  'import {seven} from "./seven.tmacro" with {type:"macro"};export const answer=seven();';
const selection = 'export type Public = "foo" extends {readonly ambientFlag:true} ? 1 : 2;';

function fixture(t: TestContext, author: string, ordinary: string) {
  const f = diskProject(t);
  f.write(
    "src/seven.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function seven():Quote<number>{return quote {7};}',
  );
  f.write("tsconfig.json", config(["src/app.ts"], { types: ["edition"], typeRoots: ["./author"] }));
  f.write("author/edition/index.d.ts", author);
  f.write("node_modules/@types/edition/index.d.ts", ordinary);
  return f;
}
function detached(f: DiskProject, out: string, proof: string, types = ["edition"]) {
  const probe = f.write("consumer.mts", `import type * as P from "./${out}/app.js"; ${proof}`);
  const cfg = f.write("consumer.json", {
    compilerOptions: {
      strict: true,
      noEmit: true,
      module: "nodenext",
      lib: ["es2022"],
      types,
    },
    files: [probe],
  });
  ok(f.node(tsc, "-p", cfg));
}
function witness(name: string, value: number) {
  return `declare const actual:${name}; const expected:${value}=actual; const inhabitant:${name}=${value};`;
}
const yes = "interface String{readonly ambientFlag:true;}";
const no = "interface String{readonly ambientFlag:false;}";
const omitted = "interface String{readonly unrelatedFlag:true;}";
for (const [caseName, author, ordinary, original, published] of [
  ["selected member has another supplier", yes, no, 1, 2],
  ["selected member disappears", yes, omitted, 1, 2],
  ["selected member appears", omitted, yes, 2, 1],
] as const) {
  test(`structural conditional: ${caseName} cannot change the public branch`, (t) => {
    const f = fixture(t, author, ordinary);
    f.write("src/app.ts", `${macro}export type Public=7;`);
    ok(f.mprog("build", "-p", f.cfg));
    const before = tree(f.path("out"));
    const receipt = tree(f.path(".mprog"));

    f.write("src/app.ts", `${macro}${selection}${witness("Public", original)}`);
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", witness("P.Public", published));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
    assert.deepEqual(tree(f.path("out")), before);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  });
}
test("conditional types keep native literal, selected shared member and absent-member results without exposing the entire boxed String", (t) => {
  const f = fixture(t, yes, no);
  const publicTypes = `
    export type True = "foo" extends "foo" ? 1 : 2;
    export type False = "foo" extends "bar" ? 1 : 2;
    export type Builtin = "foo" extends {readonly length:number} ? 1 : 2;
    export type Absent = "foo" extends {readonly neverPresent:true} ? 1 : 2;
    export type Map = Record<"field", 1>;
    export type PlainTuple = ["foo"] extends ["foo"] ? 1 : 2;
    type Literal="foo";
    export type ViaLeft = Literal extends {readonly length:number} ? 1 : 2;
    export type ViaRight = "foo" extends Literal ? 1 : 2;
  `;
  const proof = (ns: string) =>
    `declare const observed:readonly [${ns}True,${ns}False,${ns}Builtin,${ns}Absent,${ns}Map["field"],${ns}ViaLeft,${ns}ViaRight,${ns}PlainTuple];const expected:readonly [1,2,1,2,1,1,1,1]=observed;`;
  f.write("src/app.ts", `${macro}${publicTypes}${proof("")}`);
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", proof("P."));
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", proof("P."));
});
test("a shared physical supplier can select either conditional branch", (t) => {
  const f = fixture(t, omitted, yes);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types: ["edition"], typeRoots: ["./node_modules/@types"] }),
  );
  for (const [source, value] of [
    [yes, 1],
    [no, 2],
  ] as const) {
    f.write("node_modules/@types/edition/index.d.ts", source);
    f.write("src/app.ts", `${macro}${selection}${witness("Public", value)}`);
    ok(f.mprog("build", "-p", f.cfg));
    detached(f, "out", witness("P.Public", value));
  }
});

test("an author override cannot silently fall back to a shared inherited member", (t) => {
  const f = fixture(t, yes, "");
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], {
      types: ["edition", "common"],
      typeRoots: ["./author", "./node_modules/@types"],
    }),
  );
  f.write(
    "node_modules/@types/common/index.d.ts",
    "interface SharedFlag{readonly ambientFlag:boolean;} interface String extends SharedFlag{}",
  );
  f.write("src/app.ts", `${macro}${selection}${witness("Public", 1)}`);
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", witness("P.Public", 2), ["edition", "common"]);
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
});

test("unrelated scalar editions do not affect plain or numeric inherited structural operands", (t) => {
  const f = fixture(t, yes, no);
  const body = `
    interface Generic<T> { v: T }
    interface Numeric extends Generic<13> {}
    interface Plain { v: 13 }
    interface ObjectSource extends Plain {}
    export type Public = Numeric extends {v: {ambientFlag: true}} ? 1 : 2;
    export type PlainPublic = ObjectSource extends {v: 13} ? 1 : 2;
  `;
  const proof = (ns: string) =>
    `declare const observed: readonly [${ns}Public,${ns}PlainPublic]; const expected:readonly [2,1]=observed; const inhabitants:readonly [${ns}Public,${ns}PlainPublic]=[2,1];`;
  f.write("src/app.ts", macro + body + proof(""));
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", proof("P."));
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", proof("P."));
});

test("native declared heritage cannot hide a scalar payload from structural conditional ownership", (t) => {
  const f = fixture(t, yes, no);
  f.write("src/app.ts", `${macro}export type Public=7;`);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  const common = "interface Box<T>{v:T}";
  for (const heritage of [
    'interface H extends Box<"foo">{}',
    'interface Root<T> extends Box<T>{} interface H extends Root<"foo">{}',
    'interface Root<T> extends Box<"foo">{root:T} interface H extends Root<number>{}',
    'interface Plain{other:number} type Both=Box<"foo">&Plain; interface H extends Both{}',
    'type Mapped<T>={readonly [K in "v"]:T}; interface H extends Mapped<"foo">{}',
  ]) {
    f.write(
      "src/app.ts",
      macro +
        common +
        heritage +
        "export type Public=H extends {v:{ambientFlag:true}}?1:2;" +
        witness("Public", 1),
    );
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", witness("P.Public", 2));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
    assert.deepEqual(tree(f.path("out")), before);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  }
});

for (const [label, body] of [
  ["tuple operands", 'export type Public=["foo"] extends [{ambientFlag:true}]?1:2;'],
  [
    "nested native type arguments",
    'export type Public=Promise<"foo"> extends Promise<{ambientFlag:true}>?1:2;',
  ],
  ["a scalar default", 'export type Public<T="foo">=T extends {ambientFlag:true}?1:2;'],
  [
    "an open target",
    'type Test<T>="foo" extends T?1:2;export type Public=Test<{ambientFlag:true}>;',
  ],
  [
    "a deferred comparison against a nested shape",
    'interface Box<T>{v:T}type Test<T>=T extends Box<{ambientFlag:true}>?1:2;export type Public=Test<Box<"foo">>;',
  ],
  [
    "a concrete application",
    'type Test<T>=T extends {ambientFlag:true}?1:2;export type Public=Test<"foo">;',
  ],
] as const) {
  test(`a structural conditional cannot hide changed boxed suppliers inside ${label}`, (t) => {
    const f = fixture(t, yes, no);
    f.write("src/app.ts", macro + body + witness("Public", 1));
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", witness("P.Public", 2));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
  });
}

for (const [label, heritage] of [
  ["instantiated", "interface SharedFlag<T>{ readonly ambientFlag:T }"],
  ["mapped", 'type SharedFlag<T>={readonly [K in "ambientFlag"]:T};'],
] as const) {
  test(`a shared ${label} member still needs the native arguments of its actual heritage`, (t) => {
    const f = fixture(t, "type AmbientFlag=true;", "type AmbientFlag=false;");
    const types = ["edition", "common"];
    f.write(
      "tsconfig.json",
      config(["src/app.ts"], { types, typeRoots: ["./author", "./node_modules/@types"] }),
    );
    f.write(
      "node_modules/@types/common/index.d.ts",
      `${heritage}interface String extends SharedFlag<AmbientFlag>{}`,
    );
    f.write("src/app.ts", `${macro}export type Public=7;`);
    ok(f.mprog("build", "-p", f.cfg));
    const before = tree(f.path("out"));
    const receipt = tree(f.path(".mprog"));
    f.write("src/app.ts", macro + selection + witness("Public", 1));
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", witness("P.Public", 2), types);
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
    assert.deepEqual(tree(f.path("out")), before);
    assert.deepEqual(tree(f.path(".mprog")), receipt);

    // The same generic or mapped selection is publishable when both native
    // programs actually instantiate it from the shared argument.
    f.write(
      "tsconfig.json",
      config(["src/app.ts"], { types, typeRoots: ["./node_modules/@types"] }),
    );
    f.write("src/app.ts", macro + selection + witness("Public", 2));
    ok(f.mprog("build", "-p", f.cfg));
    detached(f, "out", witness("P.Public", 2), types);
  });
}

const templateDomain = (prefix: string, value: boolean) =>
  `interface String{readonly [k:\`${prefix}:\${string}\`]:${value}}`;
const family = templateDomain("tag", true);
const otherFamily = templateDomain("other", true);
for (const [label, author, ordinary, probe, from, to] of [
  ["a named member disappears", yes, omitted, '"ambientFlag"', 1, 2],
  ["a named member appears", omitted, yes, '"ambientFlag"', 2, 1],
  [
    "a native template index no longer includes the literal",
    family,
    otherFamily,
    '"tag:example"',
    1,
    2,
  ],
  ["a finite union loses one native key", yes, omitted, '"length"|"ambientFlag"', 1, 2],
] as const) {
  test(`primitive keyof membership: ${label}`, (t) => {
    const f = fixture(t, author, ordinary);
    f.write("src/app.ts", `${macro}export type Public=7;`);
    ok(f.mprog("build", "-p", f.cfg));
    const before = tree(f.path("out"));
    const receipt = tree(f.path(".mprog"));
    f.write(
      "src/app.ts",
      `${macro}export type Public=(${probe}) extends keyof string?1:2;${witness("Public", from)}`,
    );
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", witness("P.Public", to));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
    assert.deepEqual(tree(f.path("out")), before);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  });
}
test("finite native keyof probes do not demand a member value, unrelated key, or template index value", (t) => {
  const f = fixture(
    t,
    `${yes}${family}`,
    `${no}interface String{readonly extra:13}${templateDomain("tag", false)}`,
  );
  const source = `
    type Base=string;
    type Keys=keyof Base;
    type Name="ambientFlag";
    export type Known=Name extends Keys?1:2;
    export type Indexed="tag:example" extends keyof string?1:2;
    export type Missing="neverPresent" extends Keys?1:2;
    export type Finite=("length"|"includes") extends Keys?1:2;
    export type Numeric=0 extends keyof string?1:2;
    export type NumericString="0" extends keyof string?1:2;
  `;
  const proof = (prefix: string) =>
    `declare const result:readonly [${prefix}Known,${prefix}Indexed,${prefix}Missing,${prefix}Finite,${prefix}Numeric,${prefix}NumericString];const actual:readonly [1,1,2,1,1,2]=result;`;
  f.write("src/app.ts", macro + source + proof(""));
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", proof("P."));
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", proof("P."));
});
test("an unprojected primitive keyof operand must not hide a different key set", (t) => {
  const f = fixture(t, yes, omitted);
  const test = 'export type Public=Extract<keyof string,"ambientFlag"> extends never?2:1;';
  f.write("src/app.ts", macro + test + witness("Public", 1));
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", witness("P.Public", 2));
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
});

test("parentheses around the sole authored keyof witness do not change its membership proof", (t) => {
  const f = fixture(t, yes, no);
  f.write(
    "src/app.ts",
    macro +
      'type Base=string;export type Public=("ambientFlag") extends keyof (((Base)))?1:2;' +
      witness("Public", 1),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", witness("P.Public", 1));
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", witness("P.Public", 1));
});
test("an unrelated native keyof witness cannot certify an ambient/computed receiver", (t) => {
  const f = fixture(t, "type AmbientBase=string;", "type AmbientBase=number;");
  f.write(
    "src/app.ts",
    macro +
      'type Decoy=keyof number;type Receiver=AmbientBase;export type Public="length" extends keyof Receiver?1:2;' +
      witness("Public", 1),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", witness("P.Public", 2));
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
});

const computedReceivers = [
  "string & {}",
  '"foo" & {}',
  "Identity<string>",
  "Uppercase<string>",
  `\`prefix\${string}\``,
] as const;
for (const receiver of computedReceivers) {
  test(`a computed native scalar cannot hide a removed public key: ${receiver}`, (t) => {
    const f = fixture(t, yes, omitted);
    f.write(
      "src/app.ts",
      `${macro}type Identity<T>=T;export type Public="ambientFlag" extends keyof (${receiver})?1:2;${witness("Public", 1)}`,
    );
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", witness("P.Public", 2));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
  });
}
test("a whole computed native key set cannot hide the change under Extract", (t) => {
  const f = fixture(t, yes, omitted);
  f.write(
    "src/app.ts",
    macro +
      'export type Public=Extract<keyof (string & {}),"ambientFlag"> extends never?2:1;' +
      witness("Public", 1),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", witness("P.Public", 2));
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
});
test("computed native key sets with the same scalar provider ignore unrelated globals", (t) => {
  const f = fixture(t, "declare var irrelevant:13;", "declare var elsewhere:false;");
  const types = ["edition", "common"];
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types, typeRoots: ["./author", "./node_modules/@types"] }),
  );
  f.write("node_modules/@types/common/index.d.ts", yes);
  const exposed = computedReceivers
    .map((r, i) => `export type P${i}="ambientFlag" extends keyof (${r})?1:2;`)
    .join("\n");
  const proof = (ns: string) =>
    computedReceivers
      .map((_, i) => `declare const a${i}:${ns}P${i}; const e${i}:1=a${i};`)
      .join("\n");
  f.write("src/app.ts", `${macro}type Identity<T>=T;${exposed}${proof("")}`);
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", proof("P."), types);
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", proof("P."), types);
});

test("native literal or reduced scalar keyof witnesses retain an unchanged named key", (t) => {
  const f = fixture(t, yes, no);
  const body =
    'type Literal=keyof "text";export type Public="ambientFlag" extends Literal?1:2;export type Reduced="ambientFlag" extends keyof (string|never)?1:2;';
  const check = (ns: string) =>
    `declare const a:${ns}Public,b:${ns}Reduced;const p:1=a;const r:1=b;`;
  f.write("src/app.ts", macro + body + check(""));
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", check("P."));
  ok(f.mprog("build", "-p", f.cfg));
  detached(f, "out", check("P."));
});
test("an unresolved generic keyof receiver cannot hide a concrete scalar instantiation", (t) => {
  const f = fixture(t, yes, omitted);
  f.write(
    "src/app.ts",
    macro +
      'type Check<T>="ambientFlag" extends keyof T?1:2;export type Public=Check<"foo">;' +
      witness("Public", 1),
  );
  ok(f.native("--outDir", f.path("stock")));
  detached(f, "stock", witness("P.Public", 2));
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
});

for (const operand of ["E.Text", "E"]) {
  test(`heterogeneous enum keyof keeps the actual boxed member suppliers of ${operand}`, (t) => {
    const f = fixture(t, yes, omitted);
    const api = `declare global{interface Number{readonly ambientFlag:true}}enum E{Text="foo",Count=7}export type Public="ambientFlag" extends keyof ${operand}?1:2;`;
    f.write("src/app.ts", macro + api + witness("Public", 1));
    ok(f.native("--outDir", f.path("stock")));
    detached(f, "stock", witness("P.Public", 2));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
  });
}
