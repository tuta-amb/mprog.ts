import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const run = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 30000 });
function project(t: { after(f: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "tsmacro-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("help documents build, check, and expand; version is machine-readable", (t) => {
  const cwd = project(t);
  const h = run(cwd, "--help");
  assert.equal(h.status, 0, h.stderr);
  for (const word of ["build", "check", "expand", "--out-dir"]) {
    assert.match(h.stdout, new RegExp(word));
  }
  const v = run(cwd, "--version");
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+(?:-\S+)?$/);
  // Even a malformed project must not be read or executed for information flags.
  const brokenConfig = join(cwd, "tsconfig.json");
  const poisonedBuilder = join(cwd, "poison.tmacro");
  writeFileSync(brokenConfig, "{not a config");
  writeFileSync(poisonedBuilder, 'throw Error("help must not load a macro");');
  for (const command of ["build", "check", "expand"]) {
    for (const [flag, expected] of [
      ["--help", h.stdout],
      ["-h", h.stdout],
      ["--version", v.stdout],
      ["-v", v.stdout],
    ]) {
      const info = run(cwd, command, flag);
      assert.equal(info.status, 0, info.stderr);
      assert.equal(info.stdout, expected);
      assert.equal(info.stderr, "");
    }
  }
  assert.equal(run(cwd, "help").stdout, h.stdout);
  assert.equal(existsSync(join(cwd, "dist")), false);
  assert.equal(existsSync(join(cwd, ".mprog")), false);
  assert.equal(readFileSync(brokenConfig, "utf8"), "{not a config");
  assert.equal(readFileSync(poisonedBuilder, "utf8"), 'throw Error("help must not load a macro");');
});
test("rejects malformed invocations without stack traces or artifacts", (t) => {
  const cwd = project(t);
  for (const args of [
    ["explode", "main.ts"],
    ["explode", "--help"],
    ["build", "--help", "--unknown"],
    ["build", "main.ts", "--version"],
    ["build"],
    ["expand", "main.ts", "--unknown"],
    ["build", "main.ts", "--out-dir"],
  ]) {
    const p = run(cwd, ...args);
    assert.equal(p.status, 2, p.stderr);
    assert.notEqual(p.stderr.trim(), "");
    assert.doesNotMatch(p.stderr, /\n\s+at /);
  }
  assert.equal(existsSync(join(cwd, "dist")), false);
});
test("compiles a user-defined macro from disk; check and expand do not write", (t) => {
  const cwd = project(t);
  writeFileSync(
    join(cwd, "times.tmacro"),
    'import type { Quote } from "mprog.ts/meta";\nexport function twice(n: number): Quote<number> { return quote { ~{n * 2} }; }',
  );
  writeFileSync(
    join(cwd, "main.ts"),
    'import { twice as times } from "./times.tmacro" with { type: "macro" };\nexport const answer = times(times(3));',
  );
  const check = run(cwd, "check", "main.ts", "--root", ".");
  assert.equal(check.status, 0, check.stderr);
  assert.equal(existsSync(join(cwd, "dist")), false);
  const expanded = run(cwd, "expand", "main.ts", "--root", ".");
  assert.equal(expanded.status, 0, expanded.stderr);
  assert.match(expanded.stdout, /answer/);
  assert.doesNotMatch(expanded.stdout, /\.tmacro|quote\s*\{/);
  assert.equal(existsSync(join(cwd, "dist")), false);
  const built = run(cwd, "build", "main.ts", "--root", ".", "--out-dir", "result");
  assert.equal(built.status, 0, built.stderr);
  const output = readFileSync(join(cwd, "result/main.js"), "utf8");
  assert.doesNotMatch(output, /\.tmacro|Reflect\.Quote|type:\s*"macro"/);
  writeFileSync(join(cwd, "result/package.json"), '{"type":"module"}');
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'import {answer} from "./result/main.js";console.log(answer)'],
    { cwd, encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "12");
});
test("build leaves existing output untouched on a type error", (t) => {
  const cwd = project(t);
  mkdirSync(join(cwd, "dist"));
  writeFileSync(join(cwd, "dist/main.js"), "before");
  writeFileSync(join(cwd, "main.ts"), 'export const n: number = "incorrect";');
  const r = run(cwd, "build", "main.ts", "--root", ".");
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /2322|not assignable/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
  assert.equal(readFileSync(join(cwd, "dist/main.js"), "utf8"), "before");
});
test("refuses symlink output directories and does not follow linked source trees", (t) => {
  const cwd = project(t);
  const external = project(t);
  writeFileSync(join(cwd, "main.ts"), "export const n = 1;");
  symlinkSync(external, join(cwd, "dist"), "dir");
  const r = run(cwd, "build", "main.ts", "--root", ".");
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(join(external, "main.js")), false);
});

test("the real validator project narrows unknown and checks each array member at runtime", (t) => {
  const cwd = project(t);
  const fixture = fileURLToPath(new URL("../examples/validator/", import.meta.url));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
  for (const name of ["macros.tmacro", "main.ts"]) {
    writeFileSync(join(cwd, name), readFileSync(join(fixture, name)));
  }
  const built = run(cwd, "build", "main.ts", "--root", ".");
  assert.equal(built.status, 0, built.stderr);
  const js = readFileSync(join(cwd, "dist/main.js"), "utf8");
  assert.doesNotMatch(js, /\.tmacro|getTypeArg|plusOne|Reflect\.Quote|~\{/);
  const driver = `
    import assert from "node:assert/strict";
    import {validatePeople,names} from "./dist/main.js";
    const good={name:"yes",age:42}; assert.deepEqual(names([good,good,good]),["yes","yes","yes"]);
    for(const x of [null,[],[good,null,good],[good,good,{name:"ok",age:"three"}],Array(3)]) assert.throws(()=>validatePeople(x));
  `;
  const cp = spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
    cwd,
    encoding: "utf8",
    timeout: 3000,
  });
  assert.equal(cp.status, 0, cp.stderr);
  assert.match(cp.stdout, /Bob, John, Alice/);
});
