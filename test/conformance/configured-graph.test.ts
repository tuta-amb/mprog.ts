import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { toRootedFilePath } from "typescript/path";
import {
  config,
  type DiskProject,
  diskProject,
  inspect,
  installTarball,
  mapper,
  ok,
  options,
  put,
  rejected,
  tree,
} from "../support/configured-project.ts";
import { openEditor } from "../support/editor-client.ts";

const quoteImport = 'import type {Quote} from "mprog.ts/meta";\n';
const marked = 'with { type: "macro" }';

function packedProject(t: TestContext) {
  const f = diskProject(t);
  const lib = join(f.work, "macro library");
  put(join(lib, "package.json"), {
    name: "fixture-macros",
    version: "1.0.0",
    type: "module",
    files: ["definition.tmacro"],
    exports: { "./first": "./definition.tmacro", "./same": "./definition.tmacro" },
  });
  put(
    join(lib, "definition.tmacro"),
    quoteImport +
      "let count=0; export function next(): Quote<number> {const n=++count; return quote {~{n}};}",
  );
  installTarball(f, lib);
  assert.equal(lstatSync(f.path("node_modules/fixture-macros")).isSymbolicLink(), false);
  f.write("settings/base.json", {
    compilerOptions: {
      ...options,
      rootDir: "../src",
      outDir: "../out",
      paths: { "@model": ["../src/model.ts"] },
    },
  });
  f.write("tsconfig.json", {
    extends: "./settings/base.json",
    files: ["src/main.ts", "src/explicit.ts", "src/local.tmacro"],
    include: [],
    ...mapper,
  });
  f.write("src/main.ts", 'export {values} from "./impl/app.js";');
  f.write("src/explicit.ts", "export const separate = 9;");
  f.write("src/unrelated.ts", 'const excluded: never = "not a configured root";');
  f.write("src/model.ts", "export type Values = readonly number[];");
  f.write("src/impl/shared.ts", "export const bonus = 1;");
  f.write("src/finish.ts", "export function finish(n:number){return n+1;}");
  f.write("src/impl/finish.ts", "export function finish(n:number){return -n;}");
  f.write("src/build/only.ts", "export type BuildNumber = number; export const buildOnly = true;");
  f.write(
    "src/local.tmacro",
    quoteImport +
      'import type {BuildNumber} from "./build/only.js"; import {finish} from "./finish.js"; export function times(n:number): Quote<number> {const v:BuildNumber=n*20; return quote {finish(~{v})};}',
  );
  const writeApplication = (portable: boolean) =>
    f.write(
      "src/impl/app.ts",
      [
        `import {next as first} from "fixture-macros/first" ${marked};`,
        `import {next as same} from "fixture-macros/same" ${marked};`,
        `import {times} from "../local.tmacro" ${marked};`,
        'import type {Values} from "@model"; import {bonus} from "./shared.js";',
        portable
          ? "const checked: Values = [first(), same(), times(2)+bonus];export const values: readonly number[]=checked;"
          : "export const values: Values = [first(), same(), times(2)+bonus];",
      ].join("\n"),
    );
  return { f, app: writeApplication(false), writeApplication };
}

test("native control: a packed macro has one source for two subpaths; the combined project still emits a build-only helper", (t) => {
  const { f, app } = packedProject(t);
  ok(f.native("--noEmit"));
  inspect(f, (p) => {
    const sf = p.program.getSourceFile(app);
    assert.ok(sf);
    const targets = sf.statements
      .filter(ts.isImportDeclaration)
      .slice(0, 2)
      .map((i) => {
        assert.ok(ts.isStringLiteral(i.moduleSpecifier));
        const target = p.program.getResolvedModuleFromModuleSpecifier(i.moduleSpecifier);
        assert.ok(target);
        return target.resolvedFileName;
      });
    assert.equal(targets.length, 2);
    assert.equal(targets[0], targets[1]);
    assert.equal(
      realpathSync.native(targets[0]),
      realpathSync.native(f.path("node_modules/fixture-macros/definition.tmacro")),
    );
    assert.ok(
      p.program
        .emitToString()
        .outputFiles.has(toRootedFilePath(f.path("out/build/only.js"), undefined)),
    );
  });
  assert.equal(existsSync(f.path("out")), false);
});

test("configured graph: expand a re-exported non-root, preserve packed module state, publish only application dependencies", (t) => {
  const { f, app, writeApplication } = packedProject(t);
  const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));
  const consumer = f.write("downstream/tsconfig.json", {
    compilerOptions: {
      strict: true,
      noEmit: true,
      module: "nodenext",
      target: "es2022",
      lib: ["es2022"],
      types: [],
      skipLibCheck: false,
    },
    files: ["use.mts"],
  });
  const consume = (output: string) => {
    f.write(
      "downstream/use.mts",
      `import {values} from "../${output}/main.js"; const checked:readonly number[]=values; void checked;`,
    );
    return f.node(tsc, "-p", consumer, "--pretty", "false");
  };
  ok(f.mprog("check", "-p", f.root));
  const expansion = ok(f.mprog("expand", app, "-p", f.cfg));
  assert.match(expansion, /values/u);
  assert.doesNotMatch(expansion, /\.tmacro|type:\s*["']macro["']/u);
  assert.equal(existsSync(f.path("out")), false);
  // Retain the original public author-only alias as a real counterexample:
  // stock TS emits it verbatim, and a consumer without the author's paths
  // cannot resolve it. The mapper does not run in this downstream program.
  ok(f.native("--emitDeclarationOnly", "--declarationDir", f.path("stock-types")));
  assert.match(readFileSync(f.path("stock-types/impl/app.d.ts"), "utf8"), /["']@model["']/u);
  rejected(consume("stock-types"), /TS2307[^\n]*@model/u);
  // The positive still checks its actual inherited @model alias privately.
  writeApplication(true);
  ok(f.mprog("build", "-p", f.cfg));
  const emitted = tree(f.path("out"));
  for (const path of ["main.js", "impl/app.js", "impl/shared.js", "explicit.js", "finish.js"]) {
    assert.ok(emitted[path], path);
  }
  assert.ok(
    !Object.keys(emitted).some(
      (name) =>
        name.includes(".tmacro") || name.startsWith("build/") || name.startsWith("unrelated."),
    ),
  );
  const url = JSON.stringify(pathToFileURL(f.path("out/main.js")).href);
  assert.deepEqual(
    JSON.parse(
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `console.log(JSON.stringify((await import(${url})).values))`,
        ),
      ),
    ),
    [1, 2, 42],
  );
  ok(consume("out"));
  const receipt = tree(f.path(".mprog"));
  writeApplication(false);
  rejected(f.mprog("build", "-p", f.cfg), /standalone declaration proof[^\n]*@model/iu);
  assert.deepEqual(tree(f.path("out")), emitted);
  assert.deepEqual(tree(f.path(".mprog")), receipt);
  ok(consume("out"));
});

function observer(f: DiskProject) {
  f.write("node_modules/read-probe/package.json", {
    type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
  });
  f.write("node_modules/read-probe/index.d.ts", "export {};");
  const entry = f.write(
    "node_modules/read-probe/index.js",
    'import {writeFileSync} from "node:fs";writeFileSync(new URL("../../module-ran",import.meta.url),"ran");',
  );
  return { entry, marker: f.path("module-ran") };
}

test("native control: configured static checking and LSP navigation never initialize the marked module", async (t) => {
  const f = diskProject(t);
  const watch = observer(f);
  const macro = f.write(
    "src/static.tmacro",
    quoteImport +
      'import "read-probe"; throw Error("must not run in editor"); export function sleepy(n:number):Quote<number>{return quote {~{n}};}',
  );
  const source = `import {sleepy} from "./static.tmacro" ${marked};\nexport const value = sleepy(1);`;
  const main = f.write("src/main.ts", source);
  f.write("tsconfig.json", config(["src/main.ts"]));
  ok(f.native("--noEmit"));
  const editor = await openEditor(f.root);
  try {
    const uri = pathToFileURL(main).href;
    await editor.open(uri, source);
    const defs = await editor.definitions(uri, {
      line: 1,
      character: "export const value = sl".length,
    });
    const locations = Array.isArray(defs) ? defs : [defs];
    assert.ok(
      locations.some(
        (loc) => loc && !/[?#]/u.test(loc.uri) && relative(fileURLToPath(loc.uri), macro) === "",
      ),
      editor.logs(),
    );
    assert.deepEqual(await editor.diagnostics(uri), []);
  } finally {
    await editor.close();
  }
  assert.equal(existsSync(watch.marker), false);
  ok(f.node(watch.entry));
  assert.equal(
    readFileSync(watch.marker, "utf8"),
    "ran",
    "the filesystem sentinel must be observable",
  );
});

function duplicatePackages(t: TestContext) {
  const f = diskProject(t);
  const watch = observer(f);
  f.write("tsconfig.json", config(["src/a/app.ts", "src/b/app.ts"]));
  const writeVersion = (leaf: string, version: string) =>
    f.write(`src/${leaf}/node_modules/twin/package.json`, {
      name: "twin",
      version,
      type: "module",
      exports: { "./make": "./define.tmacro" },
    });
  for (const leaf of ["a", "b"]) {
    const pkg = `src/${leaf}/node_modules/twin`;
    writeVersion(leaf, "1.0.0");
    f.write(
      `src/${leaf}/app.ts`,
      `import {make} from "twin/make" ${marked}; export const value=make();`,
    );
    const body = leaf === "a" ? "const n:number=1;" : 'const n:number="wrong";';
    f.write(
      `${pkg}/define.tmacro`,
      quoteImport +
        (leaf === "b" ? 'import "read-probe"; ' : "") +
        `export function make():Quote<number>{${body}return quote {~{n}};}`,
    );
  }
  return { f, watch, writeVersion };
}

test("native control: equal package IDs redirect distinct physical macro bodies", (t) => {
  const { f, writeVersion } = duplicatePackages(t);
  ok(f.native("--noEmit"));
  inspect(f, (p) => {
    for (const name of ["a", "b"]) {
      const i = p.program.getSourceFile(f.path(`src/${name}/app.ts`))?.statements[0];
      assert.ok(i && ts.isImportDeclaration(i) && ts.isStringLiteral(i.moduleSpecifier));
      const resolved = p.program.getResolvedModuleFromModuleSpecifier(
        i.moduleSpecifier,
      )?.resolvedFileName;
      assert.ok(resolved);
      assert.ok(resolved.endsWith(`/src/${name}/node_modules/twin/define.tmacro`));
      assert.ok(
        p.program
          .getSourceFile(resolved)
          ?.fileName.endsWith("/src/a/node_modules/twin/define.tmacro"),
      );
    }
  });
  writeVersion("b", "2.0.0");
  const separate = f.native("--noEmit");
  assert.notEqual(separate.status, 0);
  assert.match(separate.stdout + separate.stderr, /2322/u);
});

test("configured graph: never certify or execute an invalid package body with another physical copy's proof", (t) => {
  const { f, watch } = duplicatePackages(t);
  const msg = rejected(
    f.mprog("build", "-p", f.cfg),
    /2322|redirect|module instance|physical|package identity/iu,
  );
  assert.match(msg, /twin|define\.tmacro|b[\\/]app\.ts/iu);
  assert.equal(existsSync(watch.marker), false);
  assert.equal(existsSync(f.path("out")), false);
});

function ambient(t: TestContext) {
  const f = diskProject(t);
  f.write(
    "src/entry.tmacro",
    quoteImport +
      'import {seed} from "./host/bridge.js"; export function make():Quote<number>{return quote {~{seed}};}',
  );
  f.write("src/host/bridge.ts", 'import "./augment.js";export const seed=1;');
  f.write(
    "src/host/augment.ts",
    'export {};declare global { interface Array<T> {slice(start:0): "host-only";} }',
  );
  f.write("src/main.ts", "export const ordinary: unknown = [1].slice(0);");
  const roots = (...extra: string[]) => f.write("tsconfig.json", config(["src/main.ts", ...extra]));
  roots("src/entry.tmacro");
  return { f, roots };
}

test("native control: equal public declaration bytes can hide a transitive overload change", (t) => {
  const { f, roots } = ambient(t);
  const observe = () =>
    inspect(f, (p) => {
      assert.deepEqual(p.program.getSemanticDiagnostics(), []);
      const sf = p.program.getSourceFile(f.path("src/main.ts"));
      const s = sf?.statements[0];
      assert.ok(s && ts.isVariableStatement(s));
      const call = s.declarationList.declarations[0].initializer;
      assert.ok(call && ts.isCallExpression(call));
      const declaration = p.checker.getResolvedSignature(call).declaration?.resolve();
      assert.ok(declaration);
      const output = p.program
        .emitToString()
        .outputFiles.get(toRootedFilePath(f.path("out/main.d.ts"), undefined));
      assert.ok(output);
      return {
        dts: output.text,
        owner: basename(declaration.getSourceFile().fileName),
        type: p.checker.typeToString(p.checker.getTypeAtLocation(call)),
      };
    });
  const combined = observe();
  roots();
  const app = observe();
  roots("src/host/augment.ts");
  const retained = observe();
  assert.equal(combined.dts, app.dts);
  assert.deepEqual([combined.owner, combined.type], ["augment.ts", '"host-only"']);
  assert.deepEqual([app.owner, app.type], ["lib.es5.d.ts", "number[]"]);
  assert.deepEqual(retained, combined);
});

test("configured graph: reject an ambient effect cut from ordinary code; an intentional application root repairs it", (t) => {
  const { f, roots } = ambient(t);
  const msg = rejected(f.mprog("check", "-p", f.cfg), /ambient|augmen|overload|global|slice/iu);
  assert.match(msg, /bridge\.ts|augment\.ts|entry\.tmacro/u);
  roots("src/entry.tmacro", "src/host/augment.ts");
  ok(f.mprog("build", "-p", f.cfg));
  assert.ok(existsSync(f.path("out/host/augment.js")));
});
