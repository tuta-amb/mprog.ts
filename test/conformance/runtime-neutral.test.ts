import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { compileProject } from "../../src/compiler.ts";

// Node hosts the test, not the application. Use a child so no other test needs
// the experimental flag, and create all application inputs inside the new realm.
const evaluate = `
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  import { createContext, runInContext, SourceTextModule } from "node:vm";
  const context = createContext(Object.create(null));
  const inRealm = (source) => runInContext(source, context);
  inRealm("delete globalThis.console");
  for (const name of ["process", "Bun", "Buffer", "require", "console", "window", "mprog"]) {
    assert.equal(inRealm(JSON.stringify(name) + " in globalThis"), false, name);
  }
  const requests = [];
  const noDependency = (name) => {
    requests.push(name);
    throw new Error("Unexpected application dependency: " + name);
  };
  const app = new SourceTextModule(readFileSync(0, "utf8"), {
    context,
    importModuleDynamically: noDependency,
  });
  await app.link(noDependency);
  await app.evaluate();
  const { total } = app.namespace;
  const good = inRealm('[{ score: 19 }, { score: 23 }]');
  const bad = inRealm('[{ score: 19 }, { score: "23" }]');
  const result = total(good);
  assert.throws(() => total(bad), /number in score at index 1/);
  assert.deepEqual(requests, [], "even a caught dynamic import is a dependency probe");
  process.stdout.write(JSON.stringify(result));
`;

test("an import-free generated validator runs as plain ECMAScript without a macro runtime", async () => {
  const macros = await readFile(
    new URL("../../examples/validator/macros.tmacro", import.meta.url),
    "utf8",
  );
  const { js } = await compileProject({
    entry: "app.ts",
    files: {
      "schema.tmacro": macros,
      "app.ts": `
        import { makeValidatorArr, plusOne } from "./schema.tmacro" with { type: "macro" };
        interface Row { score: number }
        const validate: (input: unknown) => asserts input is Row[] =
          makeValidatorArr<Row>(plusOne(1));
        export function total(input: unknown): number {
          validate(input);
          return input.reduce((sum, row) => sum + row.score, 0);
        }
      `,
    },
  });

  assert.deepEqual(Object.keys(js), ["app.js"]);
  const emitted = js["app.js"];
  // This fixture needs no host service or runtime import; other applications may use both.
  assert.doesNotMatch(
    emitted,
    /\.tmacro\b|\bmprog\.ts\b|\b(?:process|Buffer|require|Bun)\b|\b(?:node|bun):/u,
  );
  const run = spawnSync(
    process.execPath,
    ["--experimental-vm-modules", "--input-type=module", "--eval", evaluate],
    {
      input: emitted,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout), 42);
});
