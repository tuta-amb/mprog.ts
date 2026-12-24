import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { runConfiguredBuild, runConfiguredPlan } from "../../src/build-worker.ts";
import { config, diskProject, inspect, ok, rejected, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const body =
  meta +
  'const host=999; throw Error("ordinary import initialized a macro body"); export function make():Quote<number>{return quote {host};}';
const app =
  'import {make as ordinary} from "dual"; const make=()=>-99; export const answer=ordinary(); export const local=make();';
function setup(t: TestContext) {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/app.ts"]));
  const pkg = (name: string, text = body) => {
    f.write(`node_modules/${name}/package.json`, {
      name,
      version: "1.0.0",
      type: "module",
      exports: {
        ".": { types: "./signature.tmacro", import: "./runtime.js", require: "./wrong.cjs" },
      },
    });
    f.write(`node_modules/${name}/signature.tmacro`, text);
    f.write(`node_modules/${name}/runtime.js`, "export function make(){return 18;}");
    f.write(`node_modules/${name}/wrong.cjs`, 'throw Error("wrong require condition");');
  };
  pkg("dual");
  const entry = f.write("src/app.ts", app);
  return {
    f,
    pkg,
    entry,
    values: (dir: string) =>
      JSON.parse(
        ok(
          f.node(
            "--input-type=module",
            "-e",
            `const {answer,local}=await import(${JSON.stringify(pathToFileURL(f.path(`${dir}/app.js`)).href)}); console.log(JSON.stringify([answer,local]));`,
          ),
        ),
      ),
  };
}

test("a native package type condition can select a macro declaration while an ordinary named import keeps the actual Node ESM implementation", (t) => {
  const { f, entry, values } = setup(t);
  f.write("tsconfig.json", config(["src/app.ts"], { sourceMap: true, declarationMap: true }));
  ok(f.native("--outDir", f.path("control")));
  inspect(f, (p) => {
    const sf = p.program.getSourceFile(entry);
    const stmt = sf?.statements[0];
    assert.ok(stmt && ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier));
    assert.match(
      p.program.getResolvedModuleFromModuleSpecifier(stmt.moduleSpecifier)?.resolvedFileName ?? "",
      /signature\.tmacro$/u,
    );
  });
  assert.deepEqual(values("control"), [18, -99]);
  ok(f.mprog("check", "-p", f.cfg));
  assert.equal(existsSync(f.path("out")), false);
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(values("out"), [18, -99]);
  const files = tree(f.path("out"));
  const native = tree(f.path("control"));
  assert.deepEqual(Object.keys(native).sort(), [
    "app.d.ts",
    "app.d.ts.map",
    "app.js",
    "app.js.map",
  ]);
  assert.deepEqual(Object.keys(files).sort(), [".mprog-owner", ...Object.keys(native).sort()]);
  for (const [name, bytes] of Object.entries(native)) {
    assert.deepEqual(files[name], bytes, `${name} changed despite no application transformation`);
  }
  assert.match(files["app.js"].toString(), /from "dual"/u);
  assert.doesNotMatch(files["app.d.ts"].toString(), /dual|tmacro|mprog/u);
});

test("a marked local call can coexist with an ordinary package without treating the package type owner as a build-time definition", (t) => {
  const { f, values } = setup(t);
  f.write("src/other.tmacro", `${meta}export function local():Quote<number>{return quote {-99};}`);
  f.write(
    "src/app.ts",
    'import {make} from "dual"; import {local as build} from "./other.tmacro" with {type:"macro"}; export const answer=make(); export const local=build();',
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(values("out"), [18, -99]);
  f.write(
    "src/app.ts",
    'import {make} from "dual" with {type:"macro"}; export const value=make();',
  );
  const error = rejected(f.mprog("check", "-p", f.cfg), /MP_STAGE|cannot capture|build-only/u);
  assert.doesNotMatch(error, /ordinary import initialized a macro body/u);
});

test("a conditional import requires a real named executable export and a standalone declaration graph, or retains the good generation", (t) => {
  const { f } = setup(t);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  f.write("node_modules/dual/runtime.js", "export const other=23;");
  ok(f.native("--noEmit"));
  const bad = rejected(f.mprog("build", "-p", f.cfg), /named ESM export|executable export/u);
  assert.match(bad, /app\.ts:\d+/u);
  assert.deepEqual(tree(f.path("out")), before);
  f.write(
    "node_modules/dual/runtime.js",
    'throw Error("do not execute for proof"); export function make(){return 18;}',
  );
  f.write("src/app.ts", `${app} export type Leaked = typeof ordinary;`);
  ok(f.native("--noEmit"));
  rejected(f.mprog("build", "-p", f.cfg), /standalone|declaration.*(?:macro|owner)|TS2307/u);
  assert.deepEqual(tree(f.path("out")), before);
  f.write("src/app.ts", app);
  ok(f.mprog("build", "-p", f.cfg));
  assert.match(readFileSync(f.path("out/app.js"), "utf8"), /from "dual"/u);
});

test("a types-only path alias into another physical package cannot certify the original Node executable even when declarations match", (t) => {
  const { f, pkg, entry } = setup(t);
  pkg("decoy");
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { paths: { dual: ["./node_modules/decoy/signature.tmacro"] } }),
  );
  ok(f.native("--noEmit"));
  inspect(f, (p) => {
    const stmt = p.program.getSourceFile(entry)?.statements[0];
    assert.ok(stmt && ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier));
    assert.match(
      p.program.getResolvedModuleFromModuleSpecifier(stmt.moduleSpecifier)?.resolvedFileName ?? "",
      /decoy/u,
    );
  });
  rejected(f.mprog("build", "-p", f.cfg), /physical package|package identity|type owner/u);
  assert.deepEqual(tree(f.path("out")), {});
});

test("ordinary package execution stays independent of its mapper implementation in a JS-only project", (t) => {
  const { f, values } = setup(t);
  f.write("tsconfig.json", config(["src/app.ts"], { declaration: false }));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(values("out"), [18, -99]);
  assert.deepEqual(Object.keys(tree(f.path("out"))).sort(), [".mprog-owner", "app.js"]);
});

test("an ordinary external type branch cannot inject ambient types into otherwise retained app code through its build-only dependencies", (t) => {
  const { f, pkg, entry, values } = setup(t);
  pkg(
    "dual",
    meta +
      'import type {} from "../../src/build-only.js"; export function make():Quote<number>{return quote{1};}',
  );
  const augmentation = "declare global {interface BuildProof {value:number;}} export {};";
  const declaration = f.write("src/build-only.d.ts", augmentation);
  f.write("src/app.ts", `${app} const privateProof:BuildProof={value:answer};`);
  ok(f.native("--noEmit"));
  const err = rejected(f.mprog("check", "-p", f.cfg), /ambient|build-only.*application/u);
  assert.match(err, /build-only\.d\.ts/u);

  // Retain the declaration that actually supplies BuildProof. A package may
  // resolve through a long Windows directory while the config uses its 8.3
  // spelling; tsconfig.files must not introduce a second native source.
  const checked = inspect(f, (p) => {
    const stmt = p.program.getSourceFile(entry)?.statements.at(-1);
    assert.ok(stmt && ts.isVariableStatement(stmt));
    const type = stmt.declarationList.declarations[0].type;
    assert.ok(type && ts.isTypeReferenceNode(type));
    const declarations = p.checker.getSymbolAtLocation(type.typeName)?.declarations;
    assert.equal(declarations?.length, 1);
    const owner = declarations?.[0].resolve()?.getSourceFile().fileName;
    assert.ok(owner);
    assert.equal(realpathSync.native(owner), realpathSync.native(declaration));
    return owner;
  });
  f.write("tsconfig.json", config(["src/app.ts", checked], { declaration: false }));
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(values("out"), [18, -99]);
  const published = tree(f.path("out"));
  assert.deepEqual(Object.keys(published).sort(), [".mprog-owner", "app.js"]);

  // Equal bytes and a legal interface merge are not evidence that the
  // package's original contribution survived the cut.
  const decoy = f.write("other/build-only.d.ts", augmentation);
  f.write("tsconfig.json", config(["src/app.ts", decoy], { declaration: false }));
  ok(f.native("--noEmit"));
  rejected(f.mprog("build", "-p", f.cfg), /build-only\.d\.ts: build-only ambient/u);
  assert.deepEqual(tree(f.path("out")), published);
});

test("an ordinary alias cannot expose private mapped host types, but a same-named user type remains ordinary", (t) => {
  const { f } = setup(t);
  f.write("tsconfig.json", config(["src/app.ts"], { declaration: false }));
  f.write("src/app.ts", `${app} type Private=ordinary.$mprog$host;`);
  ok(f.native("--noEmit"));
  rejected(f.mprog("check", "-p", f.cfg), /private editor metadata/u);
  f.write(
    "src/app.ts",
    app +
      " declare namespace User { export type $mprog$host=number; } const valid:User.$mprog$host=answer;",
  );
  ok(f.mprog("check", "-p", f.cfg));
});

test("an ordinary dual package requires native TypeScript and loader condition agreement before an unrelated builder initializes", (t) => {
  const { f } = setup(t);
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], { declaration: false, customConditions: ["development"] }),
  );
  f.write("node_modules/dual/package.json", {
    name: "dual",
    type: "module",
    exports: {
      ".": {
        development: { types: "./dev.tmacro", import: "./dev.js" },
        types: "./signature.tmacro",
        import: "./runtime.js",
      },
    },
  });
  f.write("node_modules/dual/dev.tmacro", body);
  f.write("node_modules/dual/dev.js", "export function make(){return 71;}");
  f.write(
    "src/build.tmacro",
    `${meta}(globalThis as {console?:{error(s:string):void}}).console?.error("BUILDER-ACTUALLY-INITIALIZED"); export function one():Quote<number>{return quote {1};}`,
  );
  f.write(
    "src/app.ts",
    'import {make} from "dual"; import {one} from "./build.tmacro" with {type:"macro"}; export const answer=make()+one();',
  );
  ok(f.native("--noEmit"));
  const mismatch = rejected(f.mprog("build", "-p", f.cfg), /condition/u);
  assert.doesNotMatch(mismatch, /BUILDER-ACTUALLY-INITIALIZED/u);
  assert.deepEqual(tree(f.path("out")), {});
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const matched = f.node("--conditions=development", cli, "build", "-p", f.cfg);
  ok(matched);
  assert.match(matched.stderr, /BUILDER-ACTUALLY-INITIALIZED/u);
  assert.equal(
    ok(
      f.node(
        "--conditions=development",
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(pathToFileURL(f.path("out/app.js")).href)})).answer)`,
      ),
    ).trim(),
    "72",
  );
});

test("a JS-less conditional project cannot borrow yesterday's executable plan", (t) => {
  const { f, values } = setup(t);
  f.write("tsconfig.json", config(["src/app.ts"], { declaration: false }));
  ok(f.mprog("build", "-p", f.cfg));
  const published = tree(f.path("out"));
  for (const mode of [{ noEmit: true }, { emitDeclarationOnly: true }]) {
    f.write("tsconfig.json", config(["src/app.ts"], mode));
    ok(f.native("--noEmit", "--emitDeclarationOnly", "false"));
    rejected(f.mprog("build", "-p", f.cfg), /JavaScript output plan|prospective.*JavaScript/u);
    assert.deepEqual(tree(f.path("out")), published);
  }
  assert.deepEqual(values("out"), [18, -99]);
});

test("private dependencies of an ordinary package type condition remain private, even when they contain marked imports", (t) => {
  const { f, pkg, values } = setup(t);
  f.write("tsconfig.json", config(["src/app.ts"]));
  f.write("node_modules/dual/unused.tmacro", body);
  f.write(
    "node_modules/dual/bridge.ts",
    'import {make} from "./unused.tmacro" with {type:"macro"}; export const privateBuild=()=>make();',
  );
  pkg(
    "dual",
    `${meta}import type {privateBuild} from "./bridge.js"; export function make():Quote<number>{return quote {3};}`,
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(values("out"), [18, -99]);
  assert.deepEqual(Object.keys(tree(f.path("out"))).sort(), [".mprog-owner", "app.d.ts", "app.js"]);
});

test("a mapped signature cannot lend its own global augmentation to app code", (t) => {
  const { f, pkg } = setup(t);
  pkg(
    "dual",
    `${meta}declare global { type PrivateFromSignature = number; } export function make():Quote<number>{return quote {42};}`,
  );
  f.write("src/app.ts", `${app} const hidden:PrivateFromSignature=answer;`);
  rejected(f.native("--noEmit"), /cannot augment the global scope/u);
  rejected(f.mprog("check", "-p", f.cfg), /cannot augment the global scope/u);
  assert.deepEqual(tree(f.path("out")), {});
});

test("a fresh publication check cannot renew a conditional proof under a different custom profile even when both URLs happen to match", async (t) => {
  const { f } = setup(t);
  f.write("tsconfig.json", config(["src/app.ts"], { declaration: false }));
  const original = process.env.NODE_OPTIONS;
  try {
    const request = { config: f.cfg, removedPaths: [], build: true };
    const before = await runConfiguredPlan(request);
    assert.equal(before.kind, "expansion");
    const candidate = await runConfiguredBuild({ ...request, expectedRevision: before.revision });
    assert.ok(candidate.runtimeProofs?.length);
    assert.equal((await runConfiguredPlan({ ...request, candidate })).kind, "ready");
    process.env.NODE_OPTIONS = `${original ?? ""} --conditions=otherwise-unused`.trim();
    await assert.rejects(runConfiguredPlan({ ...request, candidate }), /condition/u);
    assert.deepEqual(tree(f.path("out")), {});
  } finally {
    if (original === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = original;
    }
  }
});

test("a fallback .d.ts cannot change a mapped public alias from number to string under an otherwise clean consumer", (t) => {
  const { f } = setup(t);
  ok(f.mprog("build", "-p", f.cfg));
  const before = tree(f.path("out"));
  f.write("node_modules/dual/runtime.d.ts", "export declare function make():string;");
  f.write(
    "src/app.ts",
    `${app} export type Reader=typeof ordinary; const prove:(fn:Reader)=>number=fn=>fn();`,
  );
  ok(f.native("--noEmit"));
  const bad = rejected(
    f.mprog("build", "-p", f.cfg),
    /standalone|declaration.*(?:identity|owner|changed)/u,
  );
  assert.match(bad, /dual|app\.d\.ts/u);
  assert.deepEqual(tree(f.path("out")), before);
});

test("publication rechecks the independent consumer when a declaration-only package manifest changes outside the authoring resolution", async (t) => {
  const { f } = setup(t);
  const manifest = (target: string) =>
    f.write("node_modules/public-shape/package.json", {
      name: "public-shape",
      version: "1.0.0",
      type: "module",
      exports: target,
    });
  manifest("./original.d.ts");
  f.write("node_modules/public-shape/original.d.ts", "export interface Shape {n:number;}");
  f.write(
    "src/app.ts",
    `${app} import type {Shape} from "public-shape"; export interface Public {shape:Shape;}`,
  );
  f.write(
    "tsconfig.json",
    config(["src/app.ts"], {
      paths: { "public-shape": ["./node_modules/public-shape/original.d.ts"] },
    }),
  );
  ok(f.native("--noEmit"));
  const request = { config: f.cfg, removedPaths: [], build: true };
  const first = await runConfiguredPlan(request);
  assert.equal(first.kind, "expansion");
  const candidate = await runConfiguredBuild({ ...request, expectedRevision: first.revision });
  assert.equal((await runConfiguredPlan({ ...request, candidate })).kind, "ready");
  manifest("./no-longer-shipped.d.ts");
  ok(f.native("--noEmit"));
  await assert.rejects(
    runConfiguredPlan({ ...request, candidate }),
    /standalone|declaration.*changed|TS2307/u,
  );
  assert.deepEqual(tree(f.path("out")), {});
});
