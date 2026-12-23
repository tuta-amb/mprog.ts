import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

/** Keep build-time observations separate from the behavior of the emitted app. */
export function buildFixture(t: TestContext, sources: Readonly<Record<string, string>>) {
  const dir = mkdtempSync(join(tmpdir(), "mprog-app-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  for (const [name, source] of Object.entries(sources)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  function run(args: readonly string[], env?: NodeJS.ProcessEnv) {
    const r = spawnSync(process.execPath, args, {
      cwd: dir,
      env,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    assert.ifError(r.error);
    return r;
  }
  return {
    root: dir,
    build: (env?: NodeJS.ProcessEnv) => run([cli, "build", "main.ts", "--root", "."], env),
    expand: () => run([cli, "expand", "main.ts", "--root", "."]),
    app: () => run(["dist/main.js"]),
  };
}
