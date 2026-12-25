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
const marked = 'import {answer} from "./math.tmacro" with {type:"macro"}; export const n=answer();';
const ambient = `export {};
  declare global { interface Invoice {total:number} interface String {receipt():string} }`;
const invoice = "export const invoice:Invoice={total:42};";
const flag =
  'export type Flag="receipt" extends keyof string ? true:false;const producer:Flag=true;';

function fixture(t: TestContext) {
  const f = diskProject(t);
  f.write(
    "src/math.tmacro",
    'import type {Quote} from "mprog.ts/meta";export function answer():Quote<number>{return quote{42}}',
  );
  f.write("src/globals.ts", ambient);
  return f;
}

// Use the stock mapper-free compiler. Import a single module like a consumer,
// or explicitly root the sibling as a control for the prior whole-set check.
function consumer(
  f: DiskProject,
  entry: string,
  proof: string,
  roots: string[] = [],
  exact = false,
) {
  const probe = f.write("client.mts", `import type * as P from "./${entry}.js";${proof}`);
  const cfg = f.write("client.json", {
    compilerOptions: {
      module: "nodenext",
      strict: true,
      lib: ["es2022"],
      types: [],
      noEmit: true,
      skipLibCheck: false,
      exactOptionalPropertyTypes: exact,
    },
    files: [probe, ...roots],
  });
  return f.node(tsc, "-p", cfg, "--pretty", "false");
}

function preserve(f: DiskProject, reason: RegExp) {
  const before = tree(f.path("out"));
  const receipt = tree(f.path(".mprog"));
  const message = rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof/u);
  assert.match(message, reason);
  assert.deepEqual(tree(f.path("out")), before);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
}

test("an emitted entry reaches a global through real transitive imports but cannot borrow a sibling root", (t) => {
  const f = fixture(t);
  f.write("tsconfig.json", config(["src/app.ts", "src/bridge.ts", "src/globals.ts"]));
  f.write("src/bridge.ts", 'import "./globals.js";');
  const app = marked + invoice;
  const proof = "declare const v:typeof P.invoice;const amount:number=v.total;";
  f.write("src/app.ts", `import "./bridge.js";${app}`);
  ok(f.mprog("build", "-p", f.cfg));
  ok(consumer(f, "out/app", proof));

  f.write("src/app.ts", app);
  ok(f.native("--outDir", f.path("stock")));
  rejected(consumer(f, "stock/app", proof), /TS2304:.*Invoice/u);
  ok(consumer(f, "stock/app", proof, ["stock/globals.d.ts"]));
  preserve(f, /TS2304:.*Invoice/u);
});

test("declaration-only output must retain the entry's conditional result even when both views typecheck", (t) => {
  const f = fixture(t);
  const files = ["src/app.ts", "src/globals.ts"];
  f.write("tsconfig.json", config(files));
  f.write("src/app.ts", `${marked}import "./globals.js";${flag}`);
  ok(f.mprog("build", "-p", f.cfg));
  const check = (expected: boolean) => `declare const v:P.Flag;const literal:${expected}=v;`;
  ok(consumer(f, "out/app", check(true)));

  f.write("tsconfig.json", config(files, { emitDeclarationOnly: true }));
  f.write("src/app.ts", marked + flag);
  ok(f.native("--outDir", f.path("stock")));
  ok(consumer(f, "stock/app", check(false)));
  ok(consumer(f, "stock/app", check(true), ["stock/globals.d.ts"]));
  preserve(f, /Flag|receipt|String/u);
});

test("an emitted non-root external module has its own declaration closure even behind a valid barrel", (t) => {
  const f = fixture(t);
  f.write("tsconfig.json", config(["src/app.ts"]));
  f.write("src/app.ts", `${marked}import "./globals.js";export {invoice} from "./internal.js";`);
  f.write("src/internal.ts", `import "./globals.js";${invoice}`);
  ok(f.mprog("build", "-p", f.cfg));
  const proof = "declare const v:typeof P.invoice;const amount:number=v.total;";
  ok(consumer(f, "out/internal", proof));
  f.write("src/internal.ts", invoice);
  ok(f.native("--outDir", f.path("stock")));
  ok(consumer(f, "stock/app", proof));
  rejected(consumer(f, "stock/internal", proof), /TS2304:.*Invoice/u);
  preserve(f, /TS2304:.*Invoice/u);
});

test("a side-effect import must recheck an internal conditional that agrees in isolation", (t) => {
  const f = fixture(t);
  f.write("tsconfig.json", config(["src/app.ts", "src/extra.ts"]));
  f.write("src/globals.ts", "export {};declare global {interface String {x:true}}");
  f.write("src/extra.ts", "export {};declare global {interface Number {y:true}}");
  // With both or neither augmentation, Flag is true. Only x changes it to false.
  f.write(
    "src/internal.ts",
    `export type Flag=[string,number] extends [{x:true},{toFixed:unknown;y?:never}]?false:true;
     const producer:Flag=true;`,
  );
  const app = `import {answer} from "./math.tmacro" with {type:"macro"};answer();
    import "./globals.js";import "./internal.js";`;
  f.write("src/app.ts", `import "./extra.js";${app}`);
  const alone = "declare const v:P.Flag;const literal:true=v;";
  const together = (dir: string, expected: boolean) =>
    `declare const v:import("./${dir}/internal.js").Flag;const literal:${expected}=v;`;
  ok(f.mprog("build", "-p", f.cfg));
  ok(consumer(f, "out/app", together("out", true)));
  ok(consumer(f, "out/internal", alone));

  f.write("src/app.ts", app);
  ok(f.native("--outDir", f.path("stock")));
  ok(consumer(f, "stock/app", together("stock", false)));
  ok(consumer(f, "stock/internal", alone));
  preserve(f, /closed conditional Flag/u);
});

test("a macro-free project retains byte-identical native output even with an implicit sibling global", (t) => {
  const f = fixture(t);
  f.write("tsconfig.json", config(["src/app.ts", "src/globals.ts"]));
  f.write("src/app.ts", invoice);
  ok(f.native("--outDir", f.path("stock")));
  ok(f.mprog("build", "-p", f.cfg));
  const out = tree(f.path("out"));
  for (const [name, bytes] of Object.entries(tree(f.path("stock")))) {
    assert.deepEqual(out[name], bytes);
  }
});

test("preserved path references load global scripts without injecting the script bundle", (t) => {
  const f = fixture(t);
  const files = ["src/app.ts", "src/globals.ts", "src/amount.ts"];
  f.write("tsconfig.json", config(files, { moduleDetection: "legacy", emitDeclarationOnly: true }));
  f.write("src/amount.ts", "type Amount=number;");
  f.write(
    "src/globals.ts",
    '/// <reference path="./amount.ts" preserve="true" />\ninterface Invoice {total:Amount}',
  );
  f.write(
    "src/app.ts",
    `/// <reference path="./globals.ts" preserve="true" />\n${marked}${invoice}`,
  );
  const proof = "declare const v:typeof P.invoice;const amount:number=v.total;";
  ok(f.native("--outDir", f.path("stock")));
  ok(consumer(f, "stock/app", proof));
  ok(f.mprog("build", "-p", f.cfg));
  ok(consumer(f, "out/app", proof));

  f.write("src/globals.ts", "interface Invoice {total:Amount}");
  ok(f.native("--outDir", f.path("stock")));
  rejected(consumer(f, "stock/app", proof), /TS2304:.*Amount/u);
  ok(consumer(f, "stock/app", proof, ["stock/amount.d.ts"]));
  preserve(f, /TS2304:.*Amount/u);
});

for (const exact of [false, true]) {
  test(`declaration consumers preserve inherited exactOptionalPropertyTypes=${exact}`, (t) => {
    const f = fixture(t);
    f.write("base.json", { compilerOptions: { exactOptionalPropertyTypes: exact } });
    f.write("tsconfig.json", { extends: "./base.json", ...config(["src/app.ts"]) });
    const expected = exact ? "exact" : "loose";
    f.write(
      "src/app.ts",
      `${marked}
    export type Flag={a:undefined} extends {a?:number} ? "loose":"exact";
    const producer:Flag="${expected}";`,
    );
    ok(f.native("--outDir", f.path("stock")));
    const proof = `declare const v:P.Flag;const literal:"${expected}"=v;`;
    ok(consumer(f, "stock/app", proof, [], exact));
    rejected(consumer(f, "stock/app", proof, [], !exact), /TS2322/u);
    ok(f.mprog("build", "-p", f.cfg));
    ok(consumer(f, "out/app", proof, [], exact));
  });
}
