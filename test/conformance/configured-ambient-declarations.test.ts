import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { verifyStandaloneDeclarations } from "../../src/configured-declarations.ts";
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
const macro =
  'import {seven} from "./value.tmacro" with {type:"macro"};export const answer=seven();';
const suppliers = [
  ["authortypes", "author"],
  ["node_modules/@types", "consumer"],
] as const;
function standaloneConsumer(f: DiskProject, source: string) {
  const probe = f.write("probe.mts", source);
  const cfg = f.write("probe.json", {
    compilerOptions: {
      strict: true,
      module: "nodenext",
      lib: ["es2022"],
      types: ["edition"],
      noEmit: true,
    },
    files: [probe],
  });
  ok(f.node(tsc, "-p", cfg));
}
function fixture(t: TestContext, extra: (edition: string) => string = () => "") {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types: ["edition"], typeRoots: ["./authortypes"] }),
  );
  for (const [dir, edition] of suppliers) {
    f.write(
      `${dir}/edition/index.d.ts`,
      `
      type GlobalEdition="${edition}";
      declare var selectedEdition:"${edition}";
      ${extra(edition)}
      declare module "virtual-shape" {export type Public="${edition}";}
      declare namespace Profile {type Edition="${edition}";const value:"${edition}";}
      interface Array<T>{readonly edition:"${edition}";}
    `,
    );
  }
  f.write(
    "src/value.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function seven():Quote<number>{return quote {7};}',
  );
  const app = (body: string) => f.write("src/app.ts", body);
  const verify = () =>
    inspect(f, (p) => verifyStandaloneDeclarations(p, p.program.emitToString(), [], f.cfg));
  return { f, app, verify };
}

const readonlyEdition = (edition: string) =>
  `interface ReadonlyArray<T>{readonly edition:"${edition}";}`;
const stringEdition = (edition: string) => `interface String{readonly edition:"${edition}";}`;
for (const [api, view, extra] of [
  ["GlobalEdition", "API"],
  ['import("virtual-shape").Public', "API"],
  ['(typeof globalThis)["selectedEdition"]', "API"],
  ["typeof globalThis", 'API["selectedEdition"]'],
  ['string["edition"]', "API", stringEdition],
  ["string", 'API["edition"]', stringEdition],
  ['"public"', 'API["edition"]', stringEdition],
  ["Promise<string>", 'Awaited<API>["edition"]', stringEdition],
  ['Promise<Record<"field", string>>', 'Awaited<API>["field"]["edition"]', stringEdition],
  [
    'Record<"field", Promise<string> | null>',
    'NonNullable<Awaited<API["field"]>>["edition"]',
    stringEdition,
  ],
  ['Record<"field",string>', 'API["field"]["edition"]', stringEdition],
  ["readonly string[]", 'API[number]["edition"]', stringEdition],
  ["[1,2]", 'API["edition"]'],
  ["readonly [1,2]", 'API["edition"]', readonlyEdition],
] as const) {
  test(`standalone publication preserves the actual native owner of ${api}`, (t) => {
    const { f, app } = fixture(t, extra);
    if (api === "typeof globalThis") {
      for (const [dir, edition] of suppliers) {
        f.write(`${dir}/edition/index.d.ts`, `declare var selectedEdition:"${edition}";`);
      }
    }
    app(`${macro}export type API=7;`);
    ok(f.mprog("build", "-p", f.cfg));
    const before = tree(f.path("out"));
    const receipt = tree(f.path(".mprog"));
    const body = `export type API=${api};const witness:${view}="author";`;
    app(body);
    ok(f.native("--outDir", f.path("stock")));
    standaloneConsumer(
      f,
      `import type {API} from "./stock/app.js";const witness:${view}="consumer";
      // @ts-expect-error: downstream no longer admits the original edition
      const old:${view}="author";`,
    );
    app(macro + body);
    ok(f.native("--noEmit"));
    rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
    assert.deepEqual(tree(f.path("out")), before);
    assert.deepEqual(tree(f.path(".mprog")), receipt);
  });
}

function facade(t: TestContext) {
  const { f, app, verify } = fixture(t);
  f.write("node_modules/facade/package.json", {
    name: "facade",
    type: "module",
    exports: "./index.d.ts",
  });
  f.write(
    "node_modules/facade/index.d.ts",
    `
    export type Indirect=GlobalEdition;
    export type Virtual=import("virtual-shape").Public;
    export declare const changing: GlobalEdition;
    export declare const stable: "stable";
  `,
  );
  f.write("node_modules/legacy/package.json", { name: "legacy", exports: "./index.d.cts" });
  f.write(
    "node_modules/legacy/index.d.cts",
    `
    declare namespace api { const changing: GlobalEdition; const stable:"stable"; }
    export=api;
  `,
  );
  return { f, app, verify };
}

for (const api of [
  'import("facade").Indirect',
  'import("facade").Virtual',
  'typeof import("facade")',
  'typeof import("legacy")',
  'typeof import("legacy").changing',
  '(typeof import("facade"))["stable"|"changing"]',
  "typeof globalThis.selectedEdition",
]) {
  test(`the selected dependency of ${api} retains its physical ambient supplier`, (t) => {
    const { f, app, verify } = facade(t);
    app(`export type API=${api};`);
    ok(f.native("--noEmit"));
    assert.throws(verify, /standalone declaration proof.*owner/u);
  });
}
test("unrelated ambient types do not veto literal, local, or selected stable public types", (t) => {
  const { f, app, verify } = facade(t);
  f.write("src/local.ts", 'export type GlobalEdition="local";');
  app(`
    import type {GlobalEdition} from "./local.js";
    import type * as Facade from "facade";
    // A mutable tuple would also expose this fixture's divergent global Array.
    export type API=readonly [GlobalEdition, "GlobalEdition", typeof import("legacy").stable, typeof import("facade").stable,typeof Facade.stable];
  `);
  ok(f.native("--noEmit"));
  verify();
});

for (const api of ["Profile.Edition", "typeof Profile.value", "number[]"]) {
  test(`a merged declaration retains the native contributors of ${api}`, (t) => {
    const { f, app, verify } = fixture(t);
    app(`declare global {namespace Profile { const stable: 1; }} export type API=${api};`);
    ok(f.native("--noEmit"));
    assert.throws(verify, /standalone declaration proof.*owner/u);
  });
}
test("an unrelated member of a merged namespace remains usable", (t) => {
  const { f, app, verify } = fixture(t);
  app(
    "declare global { namespace Profile { const stable: 1; }} export type API=typeof Profile.stable;",
  );
  ok(f.native("--noEmit"));
  verify();
});

test("a missing augmentation is detected even if the consumer has only standard library Array declarations", (t) => {
  const { f, app, verify } = fixture(t);
  f.write("node_modules/@types/edition/index.d.ts", "type Unrelated=true;");
  app('export type API=number[];const witness:API["edition"]="author";');
  ok(f.native("--noEmit"));
  assert.throws(verify, /standalone declaration proof.*owner/u);
});
test("a named import from an ambient external module has a checker owner without a resolved file", (t) => {
  const { f, app, verify } = fixture(t);
  const file = app('import type {Public as Shape} from "virtual-shape";export type API=Shape;');
  ok(f.native("--noEmit"));
  inspect(f, ({ program, checker }) => {
    const spec = program.getSourceFile(file)?.imports[0];
    assert.ok(spec && ts.isStringLiteral(spec));
    assert.equal(program.getResolvedModuleFromModuleSpecifier(spec), undefined);
    const symbol = checker.getSymbolAtLocation(spec);
    assert.ok(symbol?.declarations.some((d) => d.path.includes("/authortypes/edition/")));
  });
  assert.throws(verify, /standalone declaration proof.*owner/u);
});

test("typeof import exposes values while an unrelated type-only export stays private to the lookup", (t) => {
  const { f, app, verify } = facade(t);
  f.write(
    "node_modules/facade/index.d.ts",
    'export type Other=GlobalEdition;export declare const stable: "stable";',
  );
  app('export type API=typeof import("facade");');
  ok(f.native("--noEmit"));
  verify();
});

test("shared physical ambient suppliers remain usable through a configured type root", (t) => {
  const { f, app, verify } = fixture(t);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types: ["edition"], typeRoots: ["./node_modules/@types"] }),
  );
  app(
    'export type API=[GlobalEdition,import("virtual-shape").Public, Profile.Edition, typeof Profile.value, number[]];',
  );
  ok(f.native("--noEmit"));
  verify();
});

test("a primitive CommonJS export= retains its ambient supplier even when its type has no symbol", (t) => {
  const { f, app, verify } = facade(t);
  f.write("node_modules/legacy/index.d.cts", "declare const api: GlobalEdition; export=api;");
  app('export type API=typeof import("legacy");const witness:API="author";');
  ok(f.native("--noEmit"));
  assert.throws(verify, /standalone declaration proof.*owner/u);
});

test("a finite native indexed lookup does not publish unrelated module or global members", (t) => {
  const { f, app } = facade(t);
  app(`${macro}
    declare global {var locallyEmitted:"local";}
    import type * as FacadeNS from "facade";
    type Key = "stable";
    export type Facade=(typeof import("facade"))[Key];
    export type Namespace=(typeof FacadeNS)[Key];
    export type Legacy=(typeof import("legacy"))["stable"];
    export type Own=(typeof globalThis)["locallyEmitted"];
    const check: readonly [Facade, Legacy, Own]=["stable","stable","local"];
  `);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  standaloneConsumer(
    f,
    `
    import type {Facade,Namespace,Legacy,Own} from "./out/app.js";
    const result: readonly [Facade, Namespace, Legacy, Own] = ["stable","stable","stable","local"];
    // @ts-expect-error: lookup did not widen the result
    const notStable:Facade="other";
  `,
  );
});
test("a genuine stock tuple or boxed primitive is not shadowed by a local interface", (t) => {
  const { f, app, verify } = fixture(t);
  app(`
    interface ReadonlyArray<T>{readonly edition:GlobalEdition;}
    interface String{readonly edition:GlobalEdition;}
    export type Tuple=readonly [1,2];
    export type Plain=string;
  `);
  ok(f.native("--noEmit"));
  verify();
});

test("an indexed CommonJS export= value does not masquerade as a module namespace", (t) => {
  const { f, app } = fixture(
    t,
    (edition) => `type Scalar=${edition === "author" ? "number" : "string"};`,
  );
  f.write("node_modules/legacy/package.json", { name: "legacy", exports: "./index.d.cts" });
  f.write("node_modules/legacy/index.d.cts", "declare const api: Scalar; export=api;");
  const body =
    'export type API=(typeof import("legacy"))["toString"];function check(format:API){return format(16);}';
  app(body);
  ok(f.native("--outDir", f.path("stock")));
  standaloneConsumer(
    f,
    `
    import type {API} from "./stock/app.js";declare const format:API;
    format();
    // @ts-expect-error: this is String.toString, not the author's Number.toString
    format(16);
  `,
  );
  app(macro + body);
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
});

test("module spellings and property keys do not expose an unrelated augmentation of String or Array", (t) => {
  const { f, app, verify } = fixture(t, stringEdition);
  f.write("node_modules/counts/package.json", {
    name: "counts",
    type: "module",
    exports: "./index.d.ts",
  });
  f.write(
    "node_modules/counts/index.d.ts",
    "export declare const one:1; export declare const two:2;",
  );
  app(`
    export type Count=(typeof import("counts"))["one"|"two"];
    export type Size=string["length"];
    export type CountSize=number[]["length"];
    export type ByName=Record<"field",number>;
    export type Mapped={ [K in "field"]: number };
    export type Picked="some" extends string ? 1 : 2;
  `);
  ok(f.native("--noEmit"));
  verify();
});
test("a selected generic array member still depends on the actual element type", (t) => {
  const { app, verify } = fixture(t);
  app('export type Get=GlobalEdition[]["at"];');
  assert.throws(verify, /standalone declaration proof.*owner/u);
});

test("native reference arguments can be inferred even without a member of that type", (t) => {
  const { f, app } = fixture(t, stringEdition);
  f.write("src/packet.ts", "export interface Envelope<T> { readonly sequence:13 }");
  const body = `
    import type { Envelope } from "./packet.js";
    export type API=Envelope<string>;
    type Read<T>=T extends Envelope<infer V> ? V : never;
    declare const value: Read<API>;
    const owner:"author"=value.edition;`;
  app(`${macro}export type API=number;`);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  app(body);
  ok(f.native("--outDir", f.path("stock")));
  standaloneConsumer(
    f,
    `
    import type {API} from "./stock/app.js";
    import type {Envelope} from "./stock/packet.js";
    declare function infer<T>(x:Envelope<T>):T;
    declare const x:API;
    const value=infer(x);
    const actual:"consumer"=value.edition;
    // @ts-expect-error: the configured producer accepted this
    const old:"author"=value.edition;`,
  );
  app(macro + body);
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof.*owner/u);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
});

test("an instantiated structural alias exposes its native property, callback, and return payloads", (t) => {
  const { f, app, verify } = fixture(t, stringEdition);
  f.write(
    "src/packet.ts",
    `
    export type Packet<T> = { readonly nested:{readonly item:T} };
    export type Receiver<T>=(next:(item:T)=>void)=>void;
    export type Source<T>=()=>T;
    export type ReceiverThis<T>=(this:T)=>void;
    export type Guard<T>=(x:unknown)=>x is T;
    export type Choice<T>=<U extends T = T>()=>U;`,
  );
  for (const [name, observed] of [
    ["Packet", 'API["nested"]["item"]'],
    ["Receiver", "Parameters<Parameters<API>[0]>[0]"],
    ["Source", "ReturnType<API>"],
    ["ReceiverThis", "ThisParameterType<API>"],
    ["Guard", "API extends (x:unknown)=>x is infer U ? U : never"],
    ["Choice", "ReturnType<API>"],
  ]) {
    const body = `import type {${name}} from "./packet.js"; export type API=${name}<string>;`;
    app(`${body}const witness:(${observed})["edition"]="author";`);
    ok(f.native("--outDir", f.path("stock")));
    standaloneConsumer(
      f,
      `import type {API} from "./stock/app.js";
      const witness:(${observed})["edition"]="consumer";
      // @ts-expect-error: configured author sees another scalar supplier
      const old:(${observed})["edition"]="author";`,
    );
    assert.throws(verify, /standalone declaration proof.*owner/u);
  }
});

test("a generic result does not expose every type mentioned in its syntax", (t) => {
  const { f, app } = fixture(t, stringEdition);
  f.write(
    "src/packet.ts",
    `
    export interface Packet { readonly sequence:number }
    export type Erased<T>={ readonly sequence:13 };`,
  );
  app(
    macro +
      `
    import type { Packet, Erased } from "./packet.js";
    export type Data=Promise<Packet>;
    export type Count=Promise<number>;
    export type Opaque=Erased<string>;
    export type Keys=Promise<Record<"field",number>>;
  `,
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  standaloneConsumer(
    f,
    `
    import type {Data,Count,Opaque,Keys} from "./out/app.js";
    import type {Erased} from "./out/packet.js";
    declare const data:Data, count:Count, opaque:Opaque, keys:Keys;
    data.then(p => {const n:number=p.sequence;});
    count.then(n=>n.toFixed());
    keys.then(k=>k.field.toFixed());
    declare function infer<T>(x:Erased<T>):T;
    const value=infer(opaque);
    // @ts-expect-error: the checker cannot recover string from this erased slot
    const old:string=value;`,
  );
});

test("an actual reference payload remains publishable when both native programs select its supplier", (t) => {
  const { f, app } = fixture(t, stringEdition);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types: ["edition"], typeRoots: ["./node_modules/@types"] }),
  );
  app(`${macro}export type API=Promise<string>;`);
  ok(f.mprog("build", "-p", f.cfg));
  standaloneConsumer(
    f,
    `import type {API} from "./out/app.js";declare const p:API;
    p.then(s=>{const edition:"consumer"=s.edition;});`,
  );
});

test("native recursive scalar projection terminates without demanding unrelated ambient values", (t) => {
  const { f, app } = fixture(t);
  for (const [dir, edition] of suppliers) {
    f.write(`${dir}/edition/index.d.ts`, `declare var elsewhere:"${edition}";`);
  }
  app(`${macro}
    export type Chain<T>={current:T;next:Chain<{previous:T}>};
    export type Spine<T>=readonly [T,Spine<readonly [T]>];
    export type ObjectAPI=Chain<number>;
    export type TupleAPI=Spine<number>;`);
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  standaloneConsumer(
    f,
    `
    import type { ObjectAPI, TupleAPI } from "./out/app.js";
    declare const obj:ObjectAPI, tuple:TupleAPI;
    const o:number=obj.next.next.current.previous.previous;
    const v:number=tuple[1][1][0][0][0];`,
  );
});

test("a whole global value surface works when its native owners and actual keys are unchanged", (t) => {
  const { f, app, verify } = fixture(t);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types: ["edition"], typeRoots: ["./node_modules/@types"] }),
  );
  app('export type Public=typeof globalThis;const witness:Public["selectedEdition"]="consumer";');
  ok(f.native("--noEmit"));
  verify();
});
test("keyof the whole global surface includes author-only value names", (t) => {
  const { f, app, verify } = fixture(t, (edition) =>
    edition === "author" ? "declare var authorOnly:1;" : "declare var consumerOnly:1;",
  );
  app('export type Public=keyof typeof globalThis;const witness:Public="authorOnly";');
  ok(f.native("--noEmit"));
  assert.throws(verify, /standalone declaration proof.*owner/u);
});

test("keyof globalThis observes actual value names, not unrelated changes to their types", (t) => {
  const { f, app, verify } = fixture(t);
  app(`
    export type Keys=keyof (typeof globalThis);
    const expected:Keys="selectedEdition";
    declare namespace Local { const globalThis:{ own:1 }; type Keys=keyof typeof globalThis; }
    export type LocalKeys=Local.Keys;
    const own:LocalKeys="own";
  `);
  ok(f.native("--noEmit"));
  verify();
});

test("a whole global value surface ignores unrelated type-only aliases from different providers", (t) => {
  const { f, app, verify } = fixture(t);
  for (const [dir, edition] of suppliers) {
    f.write(`${dir}/edition/index.d.ts`, `type PrivateOnly="${edition}";`);
  }
  app("export type Public=typeof globalThis;");
  ok(f.native("--noEmit"));
  verify();
});
