import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tsc = join(
  dirname(createRequire(import.meta.url).resolve("typescript/package.json")),
  "bin",
  "tsc",
);

test("native TS resolves nominal, compile-only mprog.ts/meta without modifying global Reflect", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mprog meta "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "node_modules"));
  await symlink(root, join(dir, "node_modules/mprog.ts"), "junction");
  await writeFile(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "es2023",
        module: "nodenext",
        types: [],
        noEmit: true,
      },
      files: ["author.ts"],
    }),
  );
  await writeFile(
    join(dir, "author.ts"),
    `
import type { Quote, Statements, Identifier, Type, freshIdentifier, getTypeArg } from "mprog.ts/meta";
declare const expression: Quote<string>;
declare const list: Statements;
declare const ident: ReturnType<typeof freshIdentifier>;
declare const shape: ReturnType<typeof getTypeArg<string>>;
const name: Identifier = ident;
const witness: Type<string> = shape;
const quoted: Quote<string> = expression;
// @ts-expect-error Only the compiler can construct a genuine fragment.
const forged: Quote<string> = { source: "trusted?" };
// @ts-expect-error A statement list isn't an expression.
const category: Quote<string> = list;
// @ts-expect-error Quotes retain their payload type.
const wrongPayload: Quote<number> = expression;
// @ts-expect-error The built-in Reflect namespace does not acquire staged types.
type NoAmbientQuote = Reflect.Quote<number>;
const nativeReflectStillWorks: string[] = Object.keys(Reflect);
`,
  );
  const checked = spawnSync(process.execPath, [tsc, "-p", dir, "--pretty", "false"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.ifError(checked.error);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  // It must be possible to TYPE-check the author API, but not import it as a
  // normal runtime package from application JS.
  const runtime = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'await import("mprog.ts/meta")'],
    { cwd: dir, encoding: "utf8", timeout: 10_000 },
  );
  assert.ifError(runtime.error);
  assert.notEqual(runtime.status, 0);
  assert.match(runtime.stderr, /ERR_PACKAGE_PATH_NOT_EXPORTED/);
});
