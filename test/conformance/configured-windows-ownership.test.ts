import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, symlinkSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nativeInputSpelling } from "../../src/project-ownership.ts";
import {
  checkProjectOutputRoot,
  publishProjectOutputs,
  readProjectOwnership,
} from "../../src/project-publication.ts";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

test("two native product spellings for a new directory remain publishable on the next build", (t) => {
  const f = diskProject(t);
  f.write(
    "tsconfig.json",
    config(["src/nested/main.ts"], {
      outDir: "build",
      declarationDir: "build/NESTED",
    }),
  );
  f.write("src/nested/main.ts", "export const answer = 42;");
  // Native JS lives under nested/, declarations under NESTED/nested/.
  // On a folding volume these share a parent that does not exist yet.
  // Emit the native control elsewhere so it cannot pre-create that parent.
  ok(f.native("--outDir", f.path("stock"), "--declarationDir", f.path("stock/NESTED")));
  const products = ["nested/main.js", "NESTED/nested/main.d.ts"];
  const expected = products.map((name) => readFileSync(f.path(`stock/${name}`)));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(
    products.map((name) => readFileSync(f.path(`build/${name}`))),
    expected,
  );
  f.write("build/nested/private.txt", "unrelated");
  const before = tree(f.path("build"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.deepEqual(tree(f.path("build")), before);
  f.write("src/nested/main.ts", "export const answer = 43;");
  ok(f.mprog("build", "-p", f.cfg));
  for (const name of products) {
    assert.match(readFileSync(f.path(`build/${name}`), "utf8"), /43/u);
  }
  assert.equal(readFileSync(f.path("build/nested/private.txt"), "utf8"), "unrelated");
});

if (process.platform === "win32") {
  test("Windows 8.3 and long directories share one native build, receipt and output boundary", async (t) => {
    const f = diskProject(t);
    const long = realpathSync.native(f.root);
    // Ask the volume for a real short spelling. Some local volumes disable 8.3 names.
    const work = execFileSync(
      "cmd.exe",
      ["/d", "/c", "chcp 65001 >nul && for %I in (.) do @echo %~sI"],
      {
        cwd: f.work,
        encoding: "utf8",
      },
    ).trim();
    const short = join(work, basename(f.root));
    assert.equal(realpathSync.native(short), long);
    if (!relative(long, short)) {
      assert.ok(
        !process.env.GITHUB_ACTIONS,
        "the hosted Windows test requires an actual 8.3 directory",
      );
      t.skip("8.3 directory names unavailable on this volume");
      return;
    }

    f.write("settings/base.json", {
      compilerOptions: {
        module: "nodenext",
        types: [],
        rootDir: "../src",
        outDir: "../build/out",
        declaration: true,
      },
    });
    f.write("tsconfig.json", { extends: "./settings/base.json", files: ["src/main.ts"] });
    f.write("src/main.ts", "export const answer = 42;");
    const selected = join(short, "tsconfig.json");
    const out = join(long, "build/out");
    ok(f.mprog("build", "-p", selected));
    const initial = readProjectOwnership(selected);
    assert.equal(initial.config, selected);
    assert.equal(initial.receipt?.root, "build/out");
    assert.match(readFileSync(join(out, "main.js"), "utf8"), /42/u);
    ok(f.mprog("build", "-p", long));
    const current = readProjectOwnership(join(long, "tsconfig.json"));
    assert.equal(current.record, initial.record);
    assert.equal(current.token, initial.token);

    const nativeOut = join(short, "BUILD/out");
    const publish = (files: [string, string][]) =>
      publishProjectOutputs(current, {
        outDir: nativeOut,
        files,
        mode: "full",
        inputs: [selected],
        revalidate() {},
      });
    f.write("build/out/private.js", "mine");
    const before = tree(out);
    await assert.rejects(publish([[join(nativeOut, "private.js"), "mine"]]), /unowned/iu);
    await assert.rejects(publish([[join(short, "build/escape.js"), "bad"]]), /within/iu);
    await assert.rejects(
      publish([
        [join(out, "main.js"), "one"],
        [join(nativeOut, "main.js"), "two"],
      ]),
      /duplicate/iu,
    );
    assert.throws(
      () => checkProjectOutputRoot(current, nativeOut, [join(out, "private.js")]),
      /input/iu,
    );
    assert.throws(() => checkProjectOutputRoot(current, join(short, "other")), /relocation/iu);
    assert.deepEqual(tree(out), before);
    await publish([
      [join(out, "main.js"), "updated"],
      [join(out, "private.d.ts"), "declare type Yesterday=number;"],
    ]);
    assert.equal(readFileSync(join(out, "main.js"), "utf8"), "updated");
    assert.equal(readFileSync(join(out, "private.js"), "utf8"), "mine");

    // Both lexical spellings must hide the prior generation, not unrelated
    // declarations, when native globs would otherwise admit stale ambient types.
    f.write("vendor/out/private.d.ts", "declare type Today=number;");
    f.write("src/main.ts", "const x:Yesterday=1; export const answer:Today=x;");
    f.write("tsconfig.json", {
      compilerOptions: { strict: true, types: [], noEmit: true },
      include: ["src/*.ts", "build/out/*.d.ts", "vendor/out/*.d.ts"],
    });
    ok(f.native("--noEmit"));
    const prior = tree(out);
    for (const chosen of [selected, join(long, "tsconfig.json")]) {
      const error = rejected(f.mprog("check", "-p", chosen), /2304[^\n]*Yesterday/u);
      assert.doesNotMatch(error, /cannot find name ['"]Today/iu);
      assert.deepEqual(tree(out), prior);
    }
  });
}

if (process.platform === "win32") {
  test("the native Windows path pin leaves actual linked scopes and preserved module instances distinct", (t) => {
    const f = diskProject(t);
    const long = realpathSync.native(f.root);
    const work = execFileSync(
      "cmd.exe",
      ["/d", "/c", "chcp 65001 >nul && for %I in (.) do @echo %~sI"],
      { cwd: f.work, encoding: "utf8" },
    ).trim();
    const short = join(work, basename(f.root));
    assert.equal(realpathSync.native(short), long);
    if (!relative(long, short)) {
      assert.ok(!process.env.GITHUB_ACTIONS, "need a real Windows 8.3 directory");
      t.skip("8.3 directory names unavailable on this volume");
      return;
    }
    f.write("src/real/counter.ts", "let n=0;export function take(){return ++n}");
    symlinkSync(f.path("src/real"), f.path("src/linked"), "junction");
    f.write(
      "src/make.tmacro",
      'import type {Quote} from "mprog.ts/meta";import {take as a} from "./real/counter.js";import {take as b} from "./linked/counter.js";export function make():Quote<string>{const answer=[a(),b()].join(":");return quote{~{answer}}}',
    );
    f.write(
      "src/main.mts",
      'import {make} from "./make.tmacro" with {type:"macro"};export const answer=make();',
    );
    f.write("tsconfig.json", config(["src/main.mts"], { preserveSymlinks: true }));
    const alias = join(f.work, "actual junction");
    symlinkSync(f.root, alias, "junction");
    const linkedConfig = join(alias, "tsconfig.json");
    assert.equal(realpathSync.native(linkedConfig), join(long, "tsconfig.json"));
    assert.equal(nativeInputSpelling(linkedConfig), linkedConfig);
    assert.equal(nativeInputSpelling(join(short, "tsconfig.json")), join(long, "tsconfig.json"));

    const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
    const publicBuild = (...args: string[]) => f.node("--preserve-symlinks", cli, "build", ...args);
    const source = join(short, "src/main.mts");
    ok(publicBuild(source));
    const url = JSON.stringify(pathToFileURL(join(long, "out/main.mjs")).href);
    assert.equal(
      ok(
        f.node("--input-type=module", "-e", `import {answer} from ${url};console.log(answer)`),
      ).trim(),
      "1:1",
    );
    const before = [tree(f.path("out")), tree(f.path(".mprog"))];
    ok(publicBuild("-p", long));
    assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
    rejected(publicBuild("-p", linkedConfig), /aliased config path/u);
    assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
  });
}
