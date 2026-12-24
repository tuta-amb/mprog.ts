import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { verifyStandaloneDeclarations } from "../../src/configured-declarations.ts";
import { config, diskProject, inspect, ok, rejected, tree } from "../support/configured-project.ts";

const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")));
const macro =
  'import {seven} from "./value.tmacro" with {type:"macro"};export const answer=seven();';
function fixture(t: TestContext) {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { types: ["edition"], typeRoots: ["./authortypes"] }),
  );
  for (const [dir, edition] of [
    ["authortypes", "author"],
    ["node_modules/@types", "consumer"],
  ]) {
    f.write(
      `${dir}/edition/index.d.ts`,
      `
      type GlobalEdition="${edition}";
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

for (const api of ["GlobalEdition", 'import("virtual-shape").Public']) {
  test(`standalone publication preserves the actual native owner of ${api}`, (t) => {
    const { f, app } = fixture(t);
    app(`${macro}export type API="author";`);
    ok(f.mprog("build", "-p", f.cfg));
    const before = tree(f.path("out"));
    const receipt = tree(f.path(".mprog"));
    const body = `export type API=${api};const witness:API="author";`;
    app(body);
    ok(f.native("--outDir", f.path("stock")));
    const probe = f.write(
      "probe.mts",
      'import type {API} from "./stock/app.js";const witness:API="consumer";',
    );
    const cfg = f.write("probe.json", {
      compilerOptions: { strict: true, module: "nodenext", types: ["edition"], noEmit: true },
      files: [probe],
    });
    ok(f.node(tsc, "-p", cfg));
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
    export type API=[GlobalEdition, "GlobalEdition", typeof import("legacy").stable, typeof import("facade").stable,typeof Facade.stable];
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
