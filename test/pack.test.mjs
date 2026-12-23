import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkInstalledWorker } from "./support/worker-package.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

function node(args, cwd) {
  const p = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
  assert.ifError(p.error);
  assert.equal(p.status, 0, `node ${args.join(" ")}\n${p.stderr}\n${p.stdout}`);
  return p.stdout;
}

function npm(args, cwd) {
  // Use the npm that started the tests. A JS entry point avoids cmd.exe's
  // separate quoting rules when the checkout or tarball path contains spaces.
  const npmCli = [
    process.env.npm_execpath,
    join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
  ].find((file) => file && existsSync(file));
  assert.ok(npmCli, "Use npm run test:pack with the reference npm installation");
  return node([npmCli, ...args], cwd);
}

test("clean tarball installs the CLI, compiler API, type-only meta and native mapper", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "mprog pack "));
  t.after(() => rm(work, { recursive: true, force: true }));
  const consumer = join(work, "independent consumer");
  await mkdir(consumer);

  // npm pack exercises prepack; this consumer has no source-tree symlinks.
  const [pack] = JSON.parse(npm(["pack", "--json", "--silent", "--pack-destination", work], root));
  const names = new Set(pack.files.map((f) => f.path));
  for (const path of [
    "dist/cli.js",
    "dist/compiler.js",
    "dist/compiler.d.ts",
    "dist/mapper.js",
    "types/meta.d.ts",
    "editors/helix/README.md",
    "editors/helix/languages.toml",
    "LICENSE",
    "package.json",
  ]) {
    assert.ok(names.has(path), `package omitted ${path}`);
  }
  assert.ok(!names.has("meta.d.ts"), "the package must contain only the canonical types/meta.d.ts");
  assert.ok(
    ![...names].some((p) =>
      /^test\/|^docs\/design\/draft-|\.vsix$|(?:^|\/)(?:node_modules|\.git)(?:\/|$)|^examples\/.*\/dist\/|\.tgz$/.test(
        p,
      ),
    ),
  );
  await writeFile(
    join(consumer, "package.json"),
    JSON.stringify({ name: "mprog-consumer", type: "module", private: true }),
  );
  npm(
    [
      "install",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      join(work, pack.filename),
    ],
    consumer,
  );
  const installed = join(consumer, "node_modules", "mprog.ts");
  assert.equal((await lstat(installed)).isSymbolicLink(), false);
  assert.deepEqual(
    await readFile(join(installed, "LICENSE")),
    await readFile(join(root, "LICENSE")),
  );

  // Exercise the shipped configured-project CLI from outside both the package
  // and the selected project. No source-tree mapper, compiler, or bin lookup.
  const configured = join(consumer, "configured project 🦊");
  await mkdir(configured);
  const ordinary = "export const answer = 6 * 7;\r\n";
  const source = join(configured, "main.mts");
  await writeFile(source, ordinary);
  await writeFile(
    join(configured, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        outDir: "out",
        rootDir: ".",
        declaration: true,
        types: [],
      },
      files: ["main.mts"],
    }),
  );
  const bin = join(installed, "dist", "cli.js");
  assert.equal(node([bin, "expand", source, "-p", configured], work), ordinary);
  assert.equal(node([bin, "expand", source], work), ordinary);
  assert.equal(existsSync(join(configured, "out")), false);
  node([bin, "build", "-p", configured], work);
  assert.equal(
    node(
      ["--input-type=module", "-e", 'import {answer} from "./out/main.mjs"; console.log(answer);'],
      configured,
    ).trim(),
    "42",
  );
  assert.match(await readFile(join(configured, "out/main.d.mts"), "utf8"), /answer: number/u);

  await t.test(
    "a packed conditional library stays an ordinary named ESM import and ships a standalone declaration",
    async () => {
      const library = join(work, "dual package");
      await mkdir(library);
      await writeFile(
        join(library, "package.json"),
        JSON.stringify({
          name: "fixture-dual-ordinary",
          version: "1.0.0",
          type: "module",
          exports: { ".": { types: "./signature.tmacro", import: "./actual.mjs" } },
        }),
      );
      await writeFile(
        join(library, "signature.tmacro"),
        'import type {Quote} from "mprog.ts/meta"; throw Error("the ordinary import ran its type owner"); export function answer():Quote<number>{return quote {0};}',
      );
      await writeFile(join(library, "actual.mjs"), "export function answer(){ return 73; }");
      const [artifact] = JSON.parse(
        npm(
          ["pack", "--json", "--offline", "--ignore-scripts", "--pack-destination", work],
          library,
        ),
      );
      npm(
        [
          "install",
          "--offline",
          "--ignore-scripts",
          "--no-save",
          "--no-audit",
          "--no-fund",
          join(work, artifact.filename),
        ],
        consumer,
      );
      await writeFile(
        source,
        'import {answer as call} from "fixture-dual-ordinary"; export const answer=call();',
      );
      const cfg = join(configured, "tsconfig.json");
      const current = JSON.parse(await readFile(cfg, "utf8"));
      current.contentMappers = [{ package: "mprog.ts", extensions: [".tmacro"] }];
      await writeFile(cfg, JSON.stringify(current));
      node([bin, "build", source], work);
      assert.match(
        await readFile(join(configured, "out/main.mjs"), "utf8"),
        /from "fixture-dual-ordinary"/u,
      );
      assert.equal(
        node(
          [
            "--input-type=module",
            "-e",
            'import {answer} from "./out/main.mjs"; console.log(answer);',
          ],
          configured,
        ).trim(),
        "73",
      );
      const check = join(configured, "consumer.mts");
      await writeFile(check, 'import {answer} from "./out/main.mjs"; const ok:number=answer;');
      const native = join(consumer, "node_modules/typescript/bin/tsc");
      node([native, "--ignoreConfig", "--module", "nodenext", "--strict", "--noEmit", check], work);
    },
  );

  // Check inline links against the installed package, not files from the checkout.
  // A synthetic base resolves relative URL paths without making network requests.
  const packageUrl = new URL("https://tarball.invalid/package/");
  for (const doc of names) {
    if (!doc.endsWith(".md")) {
      continue;
    }
    const markdown = await readFile(join(installed, doc), "utf8");
    const base = new URL(doc, packageUrl);
    for (const [, href] of markdown.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/gu)) {
      const target = new URL(href, base);
      if (target.origin !== base.origin) {
        continue;
      }
      assert.ok(
        target.pathname.startsWith(packageUrl.pathname),
        `${doc}: ${href} leaves the package`,
      );
      const path = decodeURIComponent(target.pathname.slice(packageUrl.pathname.length));
      const directory = path && !path.endsWith("/") ? `${path}/` : path;
      assert.ok(
        names.has(path) || [...names].some((file) => file.startsWith(directory)),
        `${doc}: ${href} points to missing package path ${path}`,
      );
    }
  }

  await writeFile(
    join(consumer, "main.ts"),
    [
      'import { double, tokenKind } from "./double.tmacro" with { type: "macro" };',
      "export const x: number = double(21);",
      'const typeoftmp$macro1 = "captured";',
      "export const kind = tokenKind();",
    ].join("\n"),
  );
  await writeFile(
    join(consumer, "double.tmacro"),
    [
      'import { freshIdentifier, type Quote } from "mprog.ts/meta";',
      "export function tokenKind():Quote<string>{const id=freshIdentifier('tmp'); return quote{(()=>{const ~{id}=11; return typeof~{id};})()};}",
      "export function double(n: number): Quote<number> { return quote { ~{n * 2} }; }",
    ].join("\n"),
  );
  await writeFile(
    join(consumer, "api.types.ts"),
    [
      'import type { CompilerOptions, compileProject } from "mprog.ts";',
      'import type { Quote } from "mprog.ts/meta";',
      'import { double, tokenKind } from "./double.tmacro" with { type: "macro" };',
      "declare const run: typeof compileProject;",
      "// @ts-expect-error Internal builder adapters are not a package API.",
      'import type { PreparedMacroModule } from "mprog.ts";',
      "// @ts-expect-error Public callers cannot replace checked builders with raw code.",
      "run({ entry: 'main.ts', files: {}, prepareModule: () => { throw Error(); } });",
      "// @ts-expect-error The mapped signature accepts number, not string.",
      "double('not a number');",
      "// @ts-expect-error The mapped result is number, not any or string.",
      "const invalid: string = double(21);",
      "export const plan: CompilerOptions = { entry: 'main.ts', files: {} };",
      "// @ts-expect-error An object with source text isn't a fragment",
      "const forged: Quote<string> = {source: 'oops'};",
    ].join("\n"),
  );
  await writeFile(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "es2022",
        lib: ["ES2022"],
        skipLibCheck: false,
        module: "nodenext",
        rootDir: ".",
        outDir: "dist",
        types: [],
      },
      include: ["*.ts", "*.tmacro"],
      contentMappers: [{ package: "mprog.ts", extensions: [".tmacro"] }],
    }),
  );

  // Only the shipped mapper is allowed to run. tsc itself is installed *here*,
  // as a locked runtime dependency of the tarball, never read from the checkout.
  const nativeTsc = join(consumer, "node_modules/typescript/bin/tsc");
  node([nativeTsc, "-p", ".", "--runExternalCode", "--noEmit", "--pretty", "false"], consumer);
  await rm(join(consumer, "api.types.ts"));
  npm(["exec", "--offline", "--", "mprog", "build", "main.ts"], consumer);
  const emitted = await readFile(join(consumer, "dist/main.js"), "utf8");
  assert.doesNotMatch(emitted, /double\.tmacro|mprog\.ts\/meta/);
  assert.equal(
    node(
      ["--input-type=module", "-e", 'import {x,kind} from "./dist/main.js"; console.log(x,kind)'],
      consumer,
    ).trim(),
    "42 number",
  );
  assert.equal(
    node(
      [
        "--input-type=module",
        "-e",
        [
          'import {compileProject} from "mprog.ts";',
          'const plan = {entry:"main.ts",files:{"main.ts":"export const n = 1;"}};',
          'Object.defineProperty(plan, "prepareModule", {get(){throw Error("leaked internal hook");}});',
          "const {js} = await compileProject(plan);",
          'console.log(Object.keys(js).join(","));',
        ].join("\n"),
      ],
      consumer,
    ).trim(),
    "main.js",
  );
  await checkInstalledWorker(t, { consumer, installed, work, npm, node });
});

test("removing a source module produces the same tarball as a clean build", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "mprog dirty dist "));
  t.after(() => rm(work, { recursive: true, force: true }));
  // The build fixture shares only the toolchain. Its sources, output and
  // package lifecycle are local; the installed-consumer test above shares none.
  for (const path of ["src", "types", "package.json", "tsconfig.json", "tsconfig.build.json"]) {
    await cp(join(root, path), join(work, path), { recursive: true });
  }
  await cp(join(root, "scripts"), join(work, "scripts"), { recursive: true });
  await symlink(join(root, "node_modules"), join(work, "node_modules"), "junction");
  const source = join(work, "src/former-module.ts");
  await mkdir(join(work, "dist"));
  await writeFile(join(work, "dist/keep.txt"), "not generated");
  await writeFile(source, "export const former = 1;\n");
  npm(["run", "build"], work);
  const previous = (await readdir(work)).find((p) => p.startsWith(".mprog-previous-dist-"));
  assert.ok(previous, "pre-existing unowned output must be retained");
  assert.equal(await readFile(join(work, previous, "dist/keep.txt"), "utf8"), "not generated");
  assert.ok(existsSync(join(work, "dist/former-module.js")));
  await rm(source);
  const pack = () => JSON.parse(npm(["pack", "--dry-run", "--json", "--silent"], work))[0];
  await mkdir(join(work, "editors/vscode"), { recursive: true });
  await mkdir(join(work, "docs/design"), { recursive: true });
  await writeFile(join(work, "editors/vscode/local-preview.vsix"), "a developer build");
  await writeFile(join(work, "docs/design/draft-unused.md"), "a draft, not package documentation");
  const dirty = pack();
  assert.ok(
    !dirty.files.some((f) => /\.vsix$|^docs\/design\/draft-/.test(f.path)),
    "checkout-only artifacts must not ship",
  );
  assert.ok(
    !dirty.files.some((f) => f.path.startsWith("dist/former-module.")),
    "removed module leaked into the tarball",
  );
  await rm(join(work, "dist"), { recursive: true });
  assert.match(dirty.integrity, /^sha512-/);
  assert.equal(dirty.integrity, pack().integrity, "tarball depends on build history");

  const outside = join(work, "do not modify");
  await mkdir(outside);
  await writeFile(join(outside, "canary"), "kept");
  await symlink(outside, join(work, "dist/nested-link"), "junction");
  npm(["run", "build"], work);
  assert.deepEqual(
    await readdir(outside),
    ["canary"],
    "clean must not descend through a nested link",
  );

  await rm(join(work, "dist"), { recursive: true });
  await symlink(outside, join(work, "dist"), "junction");
  assert.throws(() => npm(["run", "build"], work), /Refusing to replace dist/);
  assert.deepEqual(await readdir(outside), ["canary"]);
  assert.equal(await readFile(join(outside, "canary"), "utf8"), "kept");
});
