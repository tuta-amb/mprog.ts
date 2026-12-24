import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { createFileSystemLayer } from "typescript/fs";
import { API } from "typescript/sync";
import { projectInputMask } from "../src/project-input-mask.ts";
import {
  checkProjectOutputRoot,
  publishProjectOutputs,
  readProjectOwnership,
} from "../src/project-publication.ts";
import { put, tree } from "./support/configured-project.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "mprog publishing 🦊 "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = put(join(root, "tsconfig.json"), {
    compilerOptions: { strict: true, types: [], noEmit: true },
    include: ["**/*.ts"],
  });
  const source = put(join(root, "src.ts"), "const n = 1;");
  const out = join(root, "out");
  const read = () => readProjectOwnership(config);
  function publish(
    products: Record<string, string>,
    mode: "full" | "declarations" = "full",
    rev = () => {},
  ) {
    return publishProjectOutputs(read(), {
      outDir: out,
      mode,
      files: Object.entries(products).map(([p, v]) => [join(out, p), v] as const),
      inputs: [config, source],
      revalidate: rev,
    });
  }
  return { root, config, source, out, read, publish };
}
test("full and declarations-only generations own only verified products", async (t) => {
  const f = fixture(t);
  put(join(f.out, "unrelated.txt"), "mine");
  await f.publish({
    "nested/a.js": "v1",
    "nested/a.js.map": "map",
    "a.d.ts": "d1",
    "a.d.ts.map": "map",
    "package.json": '{"type":"module"}',
  });
  await f.publish({ "b.d.ts": "d2" }, "declarations");
  assert.equal(existsSync(join(f.out, "a.d.ts")), false);
  assert.equal(existsSync(join(f.out, "a.d.ts.map")), false);
  for (const [name, want] of [
    ["nested/a.js", "v1"],
    ["nested/a.js.map", "map"],
    ["b.d.ts", "d2"],
    ["unrelated.txt", "mine"],
    ["package.json", '{"type":"module"}'],
  ]) {
    assert.equal(readFileSync(join(f.out, name), "utf8"), want);
  }
  const unchanged = tree(f.root);
  checkProjectOutputRoot(f.read(), f.out);
  assert.deepEqual(tree(f.root), unchanged, "preflight is read-only");
  await assert.rejects(f.publish({ "runtime.js": "no" }, "declarations"), /declaration/iu);
  assert.deepEqual(tree(f.root), unchanged);
  await f.publish({});
  assert.equal(existsSync(join(f.out, "nested/a.js")), false);
  assert.equal(existsSync(join(f.out, "b.d.ts")), false);
  assert.equal(existsSync(join(f.out, "package.json")), false);
  assert.equal(readFileSync(join(f.out, "unrelated.txt"), "utf8"), "mine");
});
test("selected config rather than today's outDir owns the mask, even for noEmit", async (t) => {
  const f = fixture(t);
  await f.publish({ "private.d.ts": "declare type Yesterday = number;" });
  put(join(f.root, "vendor/out/private.d.ts"), "declare type Today=number;");
  put(f.source, "let yesterday:Yesterday; let today:Today;");
  const before = tree(f.root);
  for (const name of ["out2", undefined]) {
    put(f.config, {
      compilerOptions: { strict: true, types: [], noEmit: true, outDir: name },
      include: ["**/*.ts"],
    });
    const owned = f.read();
    const mask = projectInputMask(owned.removedPaths);
    const api = new API({ cwd: f.root, fs: mask.fs });
    try {
      const preliminary = api.parseConfigFile(f.config);
      const snapshot = api.createSnapshot({
        openProjects: [f.config],
        ensurePrograms: true,
        fileSystem: createFileSystemLayer([], {
          removedPaths: mask.forRoots(preliminary.fileNames),
        }),
      });
      try {
        const p = snapshot.getConfiguredProject(f.config);
        assert.ok(p);
        const roots = p.parsedCommandLine.fileNames.map((path) => realpathSync.native(path));
        assert.ok(roots.includes(realpathSync.native(join(f.root, "vendor/out/private.d.ts"))));
        assert.ok(!roots.includes(realpathSync.native(join(f.out, "private.d.ts"))));
        const diagnostics = p.program.getSemanticDiagnostics();
        assert.deepEqual(
          diagnostics.map((d) => d.code),
          [2304],
        );
        assert.match(diagnostics[0].text, /Yesterday/u);
      } finally {
        snapshot.dispose();
      }
    } finally {
      api.close();
    }
    assert.throws(() => checkProjectOutputRoot(owned, join(f.root, "out2")), /out|relocat/iu);
  }
  assert.deepEqual(
    tree(f.out),
    Object.fromEntries(
      Object.entries(before)
        .filter(([p]) => p.startsWith("out/"))
        .map(([p, v]) => [p.slice(4), v]),
    ),
  );
  assert.equal(existsSync(join(f.root, "out2")), false);
});
test("another config, an unowned product, an edited receipt or product cannot grant ownership", async (t) => {
  const f = fixture(t);
  put(join(f.out, "mine.js"), "unchanged");
  await assert.rejects(f.publish({ "mine.js": "unchanged" }), /unowned|unrelated|owned/iu);
  assert.deepEqual(Object.keys(tree(f.out)), ["mine.js"]);
  await f.publish({ "a.js": "good" });
  const other = put(join(f.root, "other.json"), {});
  assert.throws(() => checkProjectOutputRoot(readProjectOwnership(other), f.out), /owner|config/iu);
  put(join(f.out, "a.js"), "edited");
  assert.throws(() => f.read(), /modified|changed/iu);
  assert.equal(readFileSync(join(f.out, "a.js"), "utf8"), "edited");
  put(join(f.out, "a.js"), "good");
  const marker = Object.keys(tree(f.out)).find((n) => n.startsWith(".mprog"));
  assert.ok(marker);
  put(join(f.out, marker), "unrelated");
  assert.throws(() => f.read(), /owner|receipt|manifest/iu);
});
test("stale snapshots, stale inputs and cancelled work do not change the tree", async (t) => {
  const f = fixture(t);
  const old = f.read();
  await f.publish({ "a.js": "good" });
  const before = tree(f.root);
  const ctrl = new AbortController();
  const opts = {
    outDir: f.out,
    files: [[join(f.out, "a.js"), "bad"]] as const,
    mode: "full" as const,
    inputs: [f.source],
    revalidate: () => {},
  };
  await assert.rejects(publishProjectOutputs(old, opts), /changed|stale|owner/iu);
  await assert.rejects(
    publishProjectOutputs(f.read(), {
      ...opts,
      revalidate: () => {
        throw new Error("source changed");
      },
    }),
    /source changed/u,
  );
  await assert.rejects(
    publishProjectOutputs(f.read(), {
      ...opts,
      revalidate: () => ctrl.abort(),
      signal: ctrl.signal,
    }),
    /abort/iu,
  );
  assert.deepEqual(tree(f.root), before);
});
test("layout rejects traversal, duplicate paths, source collisions and output symlinks", async (t) => {
  const f = fixture(t);
  const other = mkdtempSync(join(tmpdir(), "mprog outside "));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  const check = (files: readonly (readonly [string, string])[], inputs: string[] = [f.source]) =>
    publishProjectOutputs(f.read(), {
      outDir: f.out,
      files,
      inputs,
      mode: "full",
      revalidate: () => {},
    });
  await assert.rejects(check([[join(f.root, "escape.js"), "bad"]]), /outside|within|path/iu);
  await assert.rejects(
    check([
      [join(f.out, "a.js"), "one"],
      [join(f.out, "a.js"), "two"],
    ]),
    /duplicate|collision/iu,
  );
  const existing = put(join(f.out, "source.js"), "authored");
  await assert.rejects(check([[existing, "bad"]], [existing]), /input|source/iu);
  symlinkSync(other, join(f.out, "link"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(check([[join(f.out, "link", "bad.js"), "bad"]]), /link/iu);
  assert.equal(existsSync(join(other, "bad.js")), false);
});
test("a late filesystem error restores replaced, retired and added products plus both ownership records", async (t) => {
  const f = fixture(t);
  await f.publish({ "a.js": "old", "retired.d.ts": "owned" });
  const before = tree(f.root);
  const link = fs.linkSync;
  let replacements = 0;
  const hook = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    // Fail only at the late receipt install, after modifying the actual output tree.
    if (
      (String(to).endsWith(".json") && String(to).includes(".mprog/")) ||
      (String(to).endsWith(".json") && String(to).includes(".mprog\\"))
    ) {
      throw new Error("injected late receipt failure");
    }
    link(from, to);
    replacements++;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      f.publish({ "a.js": "new", "added.js": "new" }),
      /injected late receipt failure/u,
    );
    assert.ok(replacements >= 2);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(tree(f.root), before);
  await f.publish({ "a.js": "retry" });
  assert.equal(readFileSync(join(f.out, "a.js"), "utf8"), "retry");
});

test("cleaning the entire output directory permits a rebuild, losing only the stamp does not", async (t) => {
  const f = fixture(t);
  const products = { "a.js": "42", "a.d.ts": "declare const a:42;" };
  await f.publish(products);
  const good = tree(f.out);
  rmSync(f.out, { recursive: true });
  const missing = f.read();
  assert.ok(!missing.removedPaths.some((p) => p.startsWith(f.out)));
  await f.publish(products);
  assert.deepEqual(tree(f.out), good);
  const stamp = Object.keys(good).find((n) => n.startsWith(".mprog"));
  assert.ok(stamp);
  rmSync(join(f.out, stamp));
  assert.throws(() => f.read(), /ownership stamp/iu);
  assert.equal(readFileSync(join(f.out, "a.js"), "utf8"), "42");
});
test("parallel selected configs cannot commit two generations into the same root", async (t) => {
  const f = fixture(t);
  const other = put(join(f.root, "second.json"), {});
  const second = readProjectOwnership(other);
  const first = f.publish({ "one.js": "first" });
  const contender = publishProjectOutputs(second, {
    outDir: f.out,
    inputs: [other],
    files: [[join(f.out, "two.js"), "second"]],
    mode: "full",
    revalidate: () => {},
  });
  const [a, b] = await Promise.allSettled([first, contender]);
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected");
  assert.equal(existsSync(join(f.out, "two.js")), false);
  assert.equal(readFileSync(join(f.out, "one.js"), "utf8"), "first");
});
test("the actual volume determines whether distinct case spellings can coexist", async (t) => {
  const f = fixture(t);
  put(join(f.root, "case-probe"), "");
  const folded = existsSync(join(f.root, "CASE-PROBE"));
  const result = f.publish({ "A.js": "upper", "a.js": "lower" });
  if (folded) {
    await assert.rejects(result, /EEXIST|collision/iu);
    assert.deepEqual(tree(f.out), {});
  } else {
    await result;
    assert.equal(readFileSync(join(f.out, "A.js"), "utf8"), "upper");
    assert.equal(readFileSync(join(f.out, "a.js"), "utf8"), "lower");
  }
});

test("previous directory spellings grant only their verified product paths, including declarations-only retention", async (t) => {
  const f = fixture(t);
  const products = { "nested/a.js": "old", "NESTED/a.d.ts": "type" };
  await f.publish(products);
  const before = tree(f.root);
  await f.publish(products);
  assert.deepEqual(tree(f.root), before, "an unchanged build also preserves its receipt");
  await f.publish({ "NESTED/a.d.ts": "next type" }, "declarations");
  assert.equal(readFileSync(join(f.out, "nested/a.js"), "utf8"), "old");
  assert.equal(readFileSync(join(f.out, "NESTED/a.d.ts"), "utf8"), "next type");
  const copy = join(f.out, "NESTED/copy.js");
  fs.linkSync(join(f.out, "nested/a.js"), copy);
  const protectedTree = tree(f.root);
  await assert.rejects(f.publish({ "NESTED/copy.js": "old" }), /unowned/iu);
  if (existsSync(join(f.out, "nested/A.js"))) {
    await assert.rejects(f.publish({ "nested/A.js": "old" }), /unowned/iu);
  }
  assert.deepEqual(tree(f.root), protectedTree);
  await f.publish({ "nested/a.js": "new" });
  assert.equal(readFileSync(join(f.out, "nested/a.js"), "utf8"), "new");
  assert.equal(existsSync(join(f.out, "NESTED/a.d.ts")), false);
  assert.equal(readFileSync(copy, "utf8"), "old", "an unowned hard link survives unchanged");
});

test("a directory replaced by a link after selection cannot authorize publication", async (t) => {
  const f = fixture(t);
  await f.publish({ "app.js": "keep" });
  const owner = f.read();
  const before = tree(f.root);
  const moved = `${f.root}-moved`;
  fs.renameSync(f.root, moved);
  t.after(() => rmSync(moved, { recursive: true, force: true }));
  symlinkSync(moved, f.root, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => checkProjectOutputRoot(owner, f.out), /alias|link|changed/iu);
  await assert.rejects(f.publish({}), /alias|link/iu);
  assert.deepEqual(tree(moved), before);
});

if (process.platform !== "win32") {
  test("publication rejects a root its own receipt cannot represent", async (t) => {
    const f = fixture(t);
    const outDir = join(f.root, "build\\results");
    const before = tree(f.root);
    await assert.rejects(
      publishProjectOutputs(f.read(), {
        outDir,
        files: [[join(outDir, "app.js"), "content"]],
        mode: "full",
        inputs: [f.config],
        revalidate() {},
      }),
      /reserved|invalid/iu,
    );
    assert.deepEqual(tree(f.root), before);
  });

  test("a config file link cannot prune products of its target", async (t) => {
    const f = fixture(t);
    await f.publish({ "app.js": "keep" });
    const alias = join(f.root, "alias.json");
    symlinkSync(f.config, alias);
    const state = readProjectOwnership(alias);
    assert.equal(state.config, alias);
    assert.equal(state.record, f.read().record);
    const before = tree(f.root);
    await assert.rejects(
      publishProjectOutputs(state, {
        outDir: f.out,
        files: [],
        mode: "full",
        inputs: [alias],
        revalidate: () => assert.fail("must reject before revalidation"),
      }),
      /alias|link/iu,
    );
    assert.deepEqual(tree(f.root), before);
  });
}
