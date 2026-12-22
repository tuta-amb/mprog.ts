import assert from "node:assert/strict";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API } from "typescript/sync";
import { preservesGlobalAt } from "../src/global-binding.ts";
import { prepareMacroModule } from "../src/macro-module.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import { createProjectFileSystem } from "../src/project-filesystem.ts";

test("only genuine native globals survive across the definition and application snapshots", async () => {
  const module = await prepareMacroModule(
    "globals.tmacro",
    `
    import type {Quote} from "mprog.ts/meta";
    export function missing(): Quote<boolean> { return quote { undefined === void 0 }; }
    export function root(): Quote<number> { return quote { globalThis.Math.abs(-1) }; }
    export function value(): Quote<number> { return quote { Math.max(1,2) }; }
    export function type(): Quote<unknown> { return quote { null as Date | null }; }`,
  );
  const path = "/app.ts";
  using api = new API();
  using app = api.createSnapshot({
    fileSystem: createProjectFileSystem([
      [
        path,
        `
      export function call(undefined: number, globalThis: object) {
        type Math = string; const Date = 1;
        return true;
      }`,
      ],
    ]),
    createPrograms: [{ rootFiles: [path], compilerOptions: { strict: true, types: [] } }],
  });
  const { program, checker } = firstProject(app);
  const file = requireSourceFile(program, path);
  const fn = file.statements[0];
  assert.ok(ast.isFunctionDeclaration(fn) && fn.body);
  const pos = fn.body.statements.at(-1);
  assert.ok(pos && ast.isReturnStatement(pos));
  const site = {
    file: path,
    offset: pos.getStart(),
    reservedNames: new Set<string>(),
    preservesGlobal: preservesGlobalAt(checker, pos),
  };
  assert.throws(() => module.invoke("missing", [], {}, site), /Global 'undefined' is shadowed/);
  assert.throws(() => module.invoke("root", [], {}, site), /Global 'globalThis' is shadowed/);
  assert.match(module.invoke("value", [], {}, site), /Math.max/);
  assert.match(module.invoke("type", [], {}, site), /Date/);
});
