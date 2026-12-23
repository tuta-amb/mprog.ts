import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { openConfiguredProject } from "../../src/configured-native.ts";
import {
  runtimeImport,
  runtimeReference,
  verifyRuntimeImports,
  verifyRuntimeProof,
} from "../../src/configured-runtime.ts";
import { config, diskProject, installTarball, ok } from "../support/configured-project.ts";

const marked = 'with { type: "macro" }';
const macro = (specifier: string) =>
  `import type {Quote} from "mprog.ts/meta"; import {answer} from ${JSON.stringify(specifier)}; export function make():Quote<number>{return quote { answer() };}`;

function fixture(t: Parameters<typeof diskProject>[0], specifier: string) {
  const f = diskProject(t);
  const main = f.write(
    "src/main.ts",
    `import {make} from "./make.tmacro" ${marked}; export const answer=()=>-99; export const result=make();`,
  );
  const builder = f.write("src/make.tmacro", macro(specifier));
  f.write("tsconfig.json", config(["src/main.ts"]));
  return { f, main, builder };
}

function reference(session: ReturnType<typeof openConfiguredProject>, builder: string) {
  const canonical = session.base.program.getSourceFile(builder);
  assert.ok(canonical?.supplementalSourceFileNames?.length);
  const impl = session.base.program.getSourceFile(canonical.supplementalSourceFileNames[0]);
  assert.ok(impl);
  const named = impl.statements.filter(ts.isImportDeclaration)[1].importClause?.namedBindings;
  assert.ok(named && ts.isNamedImports(named));
  return runtimeReference(session.base, named.elements[0], `${builder}:1:50`);
}

function finalText(specifier: string) {
  return `export const answer=()=>-99; export const result=$mprog$ref1(); import {answer as $mprog$ref1} from ${JSON.stringify(specifier)};`;
}

function runtimeTests() {
  test("configured runtime transport uses retained native JS ownership, not a caller-local same-name binding", (t) => {
    const f = diskProject(t);
    const ordinary =
      'import {answer as neighbor} from "./helper.js"; export const other=neighbor();';
    const main = f.write(
      "src/app/main.ts",
      ordinary +
        `import {make} from "../macro defs/make.tmacro" ${marked}; export const answer=()=>-99; export const result=make();`,
    );
    const builder = f.write("src/macro defs/make.tmacro", macro("./helper.js"));
    f.write("src/macro defs/helper.ts", "export function answer(){return 42;}");
    f.write("src/app/helper.ts", "export function answer(){return -999;}");
    f.write("tsconfig.json", config(["src/app/main.ts"]));
    using session = openConfiguredProject(f.cfg, []);
    assert.deepEqual(session.base.program.getSemanticDiagnostics(), []);
    const ref = reference(session, builder);
    const specifier = runtimeImport(session.base, ref, main);
    assert.equal(specifier, "../macro defs/helper.js");
    using overlay = session.open([[main, ordinary + finalText(specifier)]], "application");
    const p = session.select(overlay);
    assert.deepEqual(p.program.getSemanticDiagnostics(), []);
    const emitted = p.program.emitToString();
    const edge = { ref, caller: main, alias: "$mprog$ref1" };
    verifyRuntimeImports(session.api, p, emitted, [edge], []);
    // Run the checked expansion with native CLI publication, not a TS evaluator.
    f.write("src/app/main.ts", ordinary + finalText(specifier));
    ok(f.native());
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {result,answer,other} from ${JSON.stringify(pathToFileURL(f.path("out/app/main.js")).href)}; console.log(result, answer(), other);`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), "42 -99 -999");
    const lost = new Map(
      [...emitted.outputFiles].filter(([path]) => !path.endsWith("/macro defs/helper.js")),
    );
    assert.throws(
      () =>
        verifyRuntimeImports(
          session.api,
          p,
          { ...emitted, outputFiles: lost },
          [edge],
          [f.path("out/macro defs/helper.js")],
        ),
      /native.*(?:product|output)|retired/u,
    );
  });

  test("a packed runtime package may share one declaration across two executable exports; keep the exact subpath", (t) => {
    const { f, main, builder } = fixture(t, "dual-runtime/a");
    const pkg = join(f.work, "dual");
    const put = (path: string, text: string | object) => f.write(`../dual/${path}`, text);
    put("package.json", {
      name: "dual-runtime",
      version: "1.0.0",
      type: "module",
      exports: {
        "./a": { types: "./types.d.ts", import: "./a.js" },
        "./b": { types: "./types.d.ts", import: "./b.js" },
      },
    });
    put("types.d.ts", "export declare function answer():number;");
    put("a.js", "export function answer(){return 42;}");
    put("b.js", "export function answer(){return -99;}");
    installTarball(f, pkg);
    using session = openConfiguredProject(f.cfg, []);
    assert.deepEqual(session.base.program.getSemanticDiagnostics(), []);
    const ref = reference(session, builder);
    const specifier = runtimeImport(session.base, ref, main);
    assert.equal(specifier, "dual-runtime/a");
    const edge = { ref, caller: main, alias: "$mprog$ref1" };
    using good = session.open([[main, finalText(specifier)]], "application");
    const p = session.select(good);
    assert.deepEqual(p.program.getSemanticDiagnostics(), []);
    const [proof] = verifyRuntimeImports(session.api, p, p.program.emitToString(), [edge], []);
    verifyRuntimeProof(proof);
    using bad = session.open([[main, finalText("dual-runtime/b")]], "application");
    const changed = session.select(bad);
    assert.deepEqual(changed.program.getSemanticDiagnostics(), []);
    assert.throws(
      () => verifyRuntimeImports(session.api, changed, changed.program.emitToString(), [edge], []),
      /specifier|executable identity|subpath/u,
    );
    f.write("src/main.ts", finalText(specifier));
    ok(f.native());
    assert.equal(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `import {result} from ${JSON.stringify(pathToFileURL(f.path("out/main.js")).href)}; console.log(result);`,
        ),
      ).trim(),
      "42",
    );
    // A runtime module can have an effectful initializer. The proof never imports it.
    f.write(
      "node_modules/dual-runtime/a.js",
      'throw new Error("must not run at build time"); export function answer(){return 42;}',
    );
    verifyRuntimeImports(session.api, p, p.program.emitToString(), [edge], []);
    // A declaration promises answer(), but changing executable bytes invalidates
    // this proof independently of the untouched native declaration graph.
    f.write("node_modules/dual-runtime/a.js", "export function wrong(){return 42;}");
    assert.throws(() => verifyRuntimeProof(proof), /runtime metadata or executable changed/u);
    assert.throws(
      () => verifyRuntimeImports(session.api, p, p.program.emitToString(), [edge], []),
      /named ESM export/u,
    );
  });

  test("the same native source declaration is not proof of the emitted importer's physical package instance", (t) => {
    const { f, main, builder } = fixture(t, "dual-runtime/a");
    for (const [root, value] of [
      ["src/node_modules/dual-runtime", "42"],
      ["node_modules/dual-runtime", "-99"],
    ]) {
      f.write(`${root}/package.json`, {
        name: "dual-runtime",
        version: "1.0.0",
        type: "module",
        exports: {
          "./a": { types: "./types.d.ts", import: "./a.js" },
        },
      });
      f.write(`${root}/types.d.ts`, "export declare function answer():number;");
      f.write(`${root}/a.js`, `export function answer(){return ${value};}`);
    }
    using session = openConfiguredProject(f.cfg, []);
    assert.deepEqual(session.base.program.getSemanticDiagnostics(), []);
    const ref = reference(session, builder);
    const specifier = runtimeImport(session.base, ref, main);
    using final = session.open([[main, finalText(specifier)]], "application");
    const p = session.select(final);
    assert.deepEqual(p.program.getSemanticDiagnostics(), []);
    // Both original and final source imports resolve the nested .d.ts.
    // Actual Node ESM resolution from the emitted importer differs.
    const edge = { ref, caller: main, alias: "$mprog$ref1" };
    assert.throws(
      () => verifyRuntimeImports(session.api, p, p.program.emitToString(), [edge], []),
      /different physical package executable/u,
    );
  });

  test("a direct AST export must also have valid Node ESM syntax, without executing initializers", (t) => {
    const { f, main, builder } = fixture(t, "syntax-runtime/a");
    f.write("node_modules/syntax-runtime/package.json", {
      name: "syntax-runtime",
      version: "1.0.0",
      type: "module",
      exports: { "./a": { types: "./types.d.ts", import: "./a.js" } },
    });
    f.write("node_modules/syntax-runtime/types.d.ts", "export declare function answer():number;");
    const executable = "node_modules/syntax-runtime/a.js";
    f.write(executable, "export function answer(){return 42;}");
    using session = openConfiguredProject(f.cfg, []);
    assert.deepEqual(session.base.program.getSemanticDiagnostics(), []);
    const ref = reference(session, builder);
    const specifier = runtimeImport(session.base, ref, main);
    const edge = { ref, caller: main, alias: "$mprog$ref1" };
    using final = session.open([[main, finalText(specifier)]], "application");
    const p = session.select(final);
    assert.deepEqual(p.program.getSemanticDiagnostics(), []);
    const emitted = p.program.emitToString();
    const verify = () => verifyRuntimeImports(session.api, p, emitted, [edge], []);
    assert.equal(verify().length, 1);
    for (const invalid of [
      "export function answer(){return +;}",
      "export declare function answer():number;",
      "export function answer(){return 42;} export {answer};",
    ]) {
      f.write(executable, invalid);
      assert.throws(verify, /Node ESM syntax/u, invalid);
    }
    f.write(executable, 'throw new Error("must never run"); export function answer(){return 42;}');
    const preload = f.write("unwanted.cjs", 'throw new Error("must never preload");');
    const previous = process.env.NODE_OPTIONS;
    try {
      process.env.NODE_OPTIONS = `--require=${JSON.stringify(preload)}`;
      assert.equal(verify().length, 1);
    } finally {
      if (previous === undefined) {
        delete process.env.NODE_OPTIONS;
      } else {
        process.env.NODE_OPTIONS = previous;
      }
    }
  });

  test("native copied package metadata establishes a local ESM output scope; its retirement cannot certify that link", (t) => {
    const { f, main, builder } = fixture(t, "./helper.js");
    f.write("package.json", { name: "fixture-consumer", private: true, type: "commonjs" });
    f.write("src/package.json", { type: "module" });
    f.write("src/helper.ts", "export function answer(){return 42;}");
    const metadata =
      'import scope from "./package.json" with {type:"json"}; export const format=scope.type;';
    f.write(
      "src/main.ts",
      metadata +
        `import {make} from "./make.tmacro" ${marked}; export const answer=()=>-99; export const result=make();`,
    );
    f.write("tsconfig.json", config(["src/main.ts"], { resolveJsonModule: true }));
    using session = openConfiguredProject(f.cfg, []);
    assert.deepEqual(session.base.program.getSemanticDiagnostics(), []);
    const ref = reference(session, builder);
    const specifier = runtimeImport(session.base, ref, main);
    using final = session.open([[main, metadata + finalText(specifier)]], "application");
    const p = session.select(final);
    assert.deepEqual(p.program.getSemanticDiagnostics(), []);
    const emitted = p.program.emitToString();
    assert.ok([...emitted.outputFiles].some(([path]) => path.endsWith("/out/package.json")));
    const edge = { ref, caller: main, alias: "$mprog$ref1" };
    verifyRuntimeImports(session.api, p, emitted, [edge], []);
    f.write("src/main.ts", metadata + finalText(specifier));
    ok(f.native());
    const child = f.node(
      "--input-type=module",
      "-e",
      `import {result,format} from ${JSON.stringify(pathToFileURL(f.path("out/main.js")).href)}; console.log(result,format);`,
    );
    assert.equal(ok(child).trim(), "42 module");
    const lost = new Map(
      [...emitted.outputFiles].filter(([path]) => !path.endsWith("/out/package.json")),
    );
    assert.throws(
      () =>
        verifyRuntimeImports(
          session.api,
          p,
          { ...emitted, outputFiles: lost },
          [edge],
          [f.path("out/package.json")],
        ),
      /post-publication ESM format/u,
    );
  });
}

// The production worker enables this resolution feature explicitly. Exercise
// the exact flag even when the repository's general node:test runner doesn't.
if (process.execArgv.includes("--experimental-import-meta-resolve")) {
  runtimeTests();
} else {
  test("runtime proof executes with actual Node ESM parent resolution", () => {
    const result = spawnSync(
      process.execPath,
      ["--experimental-import-meta-resolve", fileURLToPath(import.meta.url)],
      {
        encoding: "utf8",
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT"),
        ),
        timeout: 90_000,
        windowsHide: true,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(
      result.stdout,
      /native copied package metadata establishes a local ESM output scope/u,
    );
    assert.match(result.stdout, /pass 5\b/u);
  });
}
