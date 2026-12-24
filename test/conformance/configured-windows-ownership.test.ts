import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { test } from "node:test";
import {
  checkProjectOutputRoot,
  publishProjectOutputs,
  readProjectOwnership,
} from "../../src/project-publication.ts";
import { diskProject, ok, tree } from "../support/configured-project.ts";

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
    await publish([[join(out, "main.js"), "updated"]]);
    assert.equal(readFileSync(join(out, "main.js"), "utf8"), "updated");
    assert.equal(readFileSync(join(out, "private.js"), "utf8"), "mine");
  });
}
