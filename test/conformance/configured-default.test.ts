import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { config, diskProject, ok, rejected } from "../support/configured-project.ts";

test("a positional source selects its actual TypeScript project, checks unrelated roots, and respects effective outDir from an unrelated cwd", (t) => {
  const f = diskProject(t);
  const text = "export const value=42;\r\n";
  const entry = f.write("src/main.mts", text);
  f.write("src/sibling.ts", "export const bad:1=2;");
  f.write("tsconfig.json", config(["src/main.mts", "src/sibling.ts"], { outDir: "products" }));
  const bad = rejected(f.mprog("check", entry), /TS2322/u);
  assert.match(bad, /sibling\.ts/u);
  f.write("src/sibling.ts", "export const fine=1;");
  assert.equal(ok(f.mprog("expand", entry)), text);
  assert.equal(existsSync(f.path("products")), false);
  ok(f.mprog("build", entry));
  assert.match(readFileSync(f.path("products/main.mjs"), "utf8"), /42/u);
  assert.ok(existsSync(f.path("products/sibling.js")));
  assert.equal(existsSync(f.path("src/dist")), false);
});

test("the native default may be inferred when a nearer config excludes a parent-owned file; no fallback project or builder runs", (t) => {
  const f = diskProject(t);
  const entry = f.write(
    "src/main.ts",
    'import {one} from "./maker.tmacro" with {type:"macro"}; export const n=one();',
  );
  f.write(
    "src/maker.tmacro",
    'import type {Quote} from "mprog.ts/meta"; throw new Error("unexpected builder initialization"); export function one():Quote<number>{return quote{1};}',
  );
  f.write("tsconfig.json", config(["src/main.ts"]));
  f.write("src/other.ts", "export const other=1;");
  f.write("src/tsconfig.json", config(["other.ts"], { rootDir: ".", noEmit: true }));
  const inferred = rejected(f.mprog("check", entry), /no native configured default project/u);
  assert.match(inferred, /-p/u);
  assert.match(inferred, /--root/u);
  assert.doesNotMatch(inferred, /unexpected builder initialization/u);
  assert.equal(existsSync(f.path("src/dist")), false);
  assert.equal(existsSync(f.path("out")), false);
  assert.match(
    rejected(f.mprog("check", "-p", f.cfg), /unexpected builder initialization/u),
    /maker\.tmacro/u,
  );
});

test("closed disk input is explicit; a file without a native project never silently builds a different graph", (t) => {
  const f = diskProject(t);
  const entry = f.write("src/standalone.ts", "export const n=42;");
  const inferred = rejected(f.mprog("build", entry), /no native configured default project/u);
  assert.match(inferred, /-p/u);
  assert.match(inferred, /--root/u);
  assert.equal(existsSync(f.path("src/dist")), false);
  rejected(f.mprog("build", entry, "--out-dir", "elsewhere"), /--root/u);
  ok(f.mprog("build", entry, "--root", f.path("src"), "--out-dir", "closed"));
  assert.match(readFileSync(f.path("src/closed/standalone.js"), "utf8"), /42/u);
});
