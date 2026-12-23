import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";

const helper = new URL("../../src/configured-conditions.ts", import.meta.url).href;

function fixture(t: TestContext) {
  // Real URL normalization, scoped packages, subpath exports and a final
  // importer that does not yet exist on disk.
  const root = mkdtempSync(join(tmpdir(), "mprog conditions # "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function put(relative: string, content: string) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  }
  const pkg = "node_modules/@fixture/dual";
  const manifest = put(
    `${pkg}/package.json`,
    JSON.stringify({
      name: "@fixture/dual",
      type: "module",
      exports: {
        "./sub": {
          types: "./signature.tmacro",
          development: "./dev.mjs",
          production: "./prod.mjs",
          import: "./entry.mjs",
        },
        "./commonjs": { types: "./signature.tmacro", import: "./wrong.cjs" },
        "./missing": { types: "./signature.tmacro", import: "./missing.mjs" },
      },
    }),
  );
  const declaration = put(`${pkg}/signature.tmacro`, "export function one():number {return 99;}");
  const moduleText = 'throw Error("must not evaluate for proof"); export function one(){return 1;}';
  const dev = put(`${pkg}/dev.mjs`, moduleText);
  const prod = put(`${pkg}/prod.mjs`, moduleText);
  const entry = put(`${pkg}/entry.mjs`, moduleText);
  const commonjs = put(`${pkg}/wrong.cjs`, 'throw Error("must not evaluate");');
  const importer = `${root}/dist/../dist/app.mjs`;
  const source = put("src/app.ts", "");
  put("node_modules/decoy/package.json", JSON.stringify({ name: "decoy", type: "module" }));
  const decoy = put(
    "node_modules/decoy/signature.tmacro",
    "export function one():number {return 99;}",
  );
  return {
    manifest,
    declaration,
    dev,
    prod,
    entry,
    commonjs,
    missing: join(root, pkg, "missing.mjs"),
    importer,
    source,
    decoy,
  };
}

function verify(
  actual: readonly string[],
  configured: readonly string[],
  importer: string,
  declaration: string,
  expected: string,
  subpath = "sub",
  nodeOptions?: string,
) {
  return spawnSync(
    process.execPath,
    [
      "--experimental-import-meta-resolve",
      ...actual.map((condition) => `--conditions=${condition}`),
      "--input-type=module",
      "-e",
      `import {verifyConditionalResolution} from ${JSON.stringify(helper)};
      const args=JSON.parse(process.argv[1]);
      const parent=new URL(args[6]);
      let before; try {before=import.meta.resolve(args[0],parent)} catch {}
      console.log(verifyConditionalResolution(...args.slice(0,6)));
      if(before!==import.meta.resolve(args[0],parent)) throw Error("native resolution changed");
      console.log(import.meta.resolve(args[0],new URL(args[6])));`,
      JSON.stringify([
        `@fixture/dual/${subpath}`,
        importer,
        pathToFileURL(expected).href,
        declaration,
        configured,
        "app.ts:1:1",
        pathToFileURL(importer).href,
      ]),
    ],
    {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "NODE_OPTIONS"),
        ),
        ...(nodeOptions && { NODE_OPTIONS: nodeOptions }),
      },
    },
  );
}
function success(result: ReturnType<typeof verify>, manifest: string, module: string) {
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/u), [manifest, pathToFileURL(module).href]);
}
function failure(result: ReturnType<typeof verify>, reason: RegExp) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /app\.ts:1:1/u);
  assert.match(result.stderr, reason);
  assert.doesNotMatch(result.stderr, /must not evaluate/u);
}

test("native emitted and original importer agree with configured custom Node conditions without evaluating the module", (t) => {
  const f = fixture(t);
  success(
    verify(["development"], ["development"], f.importer, f.declaration, f.dev),
    f.manifest,
    f.dev,
  );
  success(
    verify([], ["production"], f.source, f.declaration, f.prod, "sub", "--conditions=production"),
    f.manifest,
    f.prod,
  );
  success(verify([], [], f.importer, f.declaration, f.entry), f.manifest, f.entry);
});

test("strict configured profile rejects the actual alternate runtime condition and undeclared custom condition", (t) => {
  const f = fixture(t);
  failure(
    verify(["production"], ["development"], f.importer, f.declaration, f.prod),
    /condition.*(?:match|profile|differ)/iu,
  );
  failure(
    verify(["development"], [], f.importer, f.declaration, f.dev),
    /condition.*(?:match|profile|differ)/iu,
  );
});

test("mapped declaration cannot itself be loaded, nor admit CommonJS or a missing executable", (t) => {
  const f = fixture(t);
  failure(
    verify(["types"], ["types"], f.importer, f.declaration, f.declaration),
    /ESM|executable|format/u,
  );
  failure(verify([], [], f.importer, f.declaration, f.commonjs, "commonjs"), /ESM|format/u);
  failure(verify([], [], f.importer, f.declaration, f.missing, "missing"), /resolve|missing/u);
});

test("native physical package and the expected actual executable identity must both match", (t) => {
  const f = fixture(t);
  failure(verify([], [], f.importer, f.decoy, f.entry), /physical package/u);
  failure(verify([], [], f.importer, f.declaration, f.dev), /executable identity/u);
});

test("observing the native ESM conditions alone does not claim that a prospective target already exists or executes", (t) => {
  const f = fixture(t);
  const probe = (conditions: string[]) =>
    spawnSync(
      process.execPath,
      [
        "--experimental-import-meta-resolve",
        "--input-type=module",
        "-e",
        `import {verifyImportConditions} from ${JSON.stringify(helper)};
    const [path,url,conditions]=JSON.parse(process.argv[1]);
    verifyImportConditions('@fixture/dual/missing',path,url,conditions,'app.ts:1:1');
    console.log('profile only');`,
        JSON.stringify([f.importer, pathToFileURL(f.missing).href, conditions]),
      ],
      {
        encoding: "utf8",
        timeout: 15000,
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "NODE_OPTIONS"),
        ),
      },
    );
  const match = probe([]);
  assert.equal(match.status, 0, match.stderr);
  assert.equal(match.stdout.trim(), "profile only");
  const mismatch = probe(["development"]);
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.match(mismatch.stderr, /conditions do not match/u);
  // The stricter mapped-signature proof still needs an actual executable.
  failure(verify([], [], f.importer, f.declaration, f.missing, "missing"), /missing/u);
});
