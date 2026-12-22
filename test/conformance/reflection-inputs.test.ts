import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind } from "typescript/sync";
import { compileProject } from "../../src/api.ts";
import { createProjectFileSystem } from "../../src/project-filesystem.ts";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import {getTypeArg, type Quote, type Type} from "mprog.ts/meta";';

function project(
  exports: string,
  body: string,
  caller: string,
  other: Record<string, string> = {},
) {
  return {
    entry: "main.ts",
    files: {
      ...other,
      "ops.tmacro": meta + "\n" + body,
      "main.ts": `import {${exports}} from "./ops.tmacro" with {type:"macro"};\n${caller}`,
    },
  };
}
async function observed(input: ReturnType<typeof project>): Promise<unknown> {
  const { js } = await compileProject(input);
  return (await import(`data:text/javascript,${encodeURIComponent(js["main.js"])}`)).default;
}

test("reflection follows explicit, inferred and return-context-only instantiations", async () => {
  const input = project(
    "sample,reader",
    `
    function label(t: Type): string {
      return t.fields.find(f => f.name === "value")?.type.kind ?? t.kind;
    }
    export function sample<T>(_value: Quote<T>): Quote<string> {
      return quote { ~{label(getTypeArg<T>())} };
    }
    export function reader<T>(): Quote<(value: T) => string> {
      const result = label(getTypeArg<T>()); return quote { (_value: unknown) => ~{result} };
    }`,
    `
    interface Box<T> {value:T}
    const nums: Box<number> = {value: 1};
    const strings: Box<string> = {value: "one"};
    const fromContext: (row: Box<boolean>) => string = reader();
    const unconstrained = reader();
    export default [sample<Box<number>>(nums), sample(nums), sample(strings), fromContext({value: true}), unconstrained(0)];`,
  );
  assert.deepEqual(await observed(input), ["number", "number", "string", "boolean", "unknown"]);
});

test("mixed keys reflect the instantiated symbol field without exposing a synthetic name", async () => {
  const input = project(
    "describe",
    `
    export function describe<T>(): Quote<string> {
      const fields = getTypeArg<T>().fields;
      const named = fields.filter(f => f.name !== undefined).map(f => f.name.toUpperCase()).sort();
      const unnamed = fields.find(f => f.name === undefined);
      return quote { ~{JSON.stringify([fields.length, named, unnamed?.type.kind, unnamed?.optional])} };
    }`,
    `
    declare const key: unique symbol;
    interface Row<T> { name: string; "__@key"?: boolean; [key]: T }
    export default describe<Row<number>>();`,
  );
  const result = await observed(input);
  assert.ok(typeof result === "string");
  assert.deepEqual(JSON.parse(result), [3, ["NAME", "__@KEY"], "number", false]);
});

test("inspecting a child of a recursive generic type terminates with its instantiated field", async () => {
  const input = project(
    "childValue",
    `
    export function childValue<T>(): Quote<string> {
      const root=getTypeArg<T>();
      const child=root.fields.find(f => f.name==="next")?.type;
      const value=child?.fields.find(f => f.name==="value")?.type;
      return quote { ~{value?.kind ?? "missing"} };
    }`,
    `interface Tree<T>{ next:Tree<T>; value:T } export default childValue<Tree<number>>();`,
  );
  assert.equal(await observed(input), "number");
});

const remap = `type Row<K extends string> = {
  [P in "stable" | "other" as P extends "stable" ? "score" : K]: number
};`;

test("an open or incomplete key set never certifies a finite named record", async () => {
  const input = project(
    "finite",
    `
    export function finite<T>(): Quote<boolean> { return quote { ~{getTypeArg<T>().finiteRecord} }; }`,
    `
    ${remap}
    function generic<K extends string>() { return [finite<Row<K>>(), finite<Record<"score"|K, number>>()]; }
    declare const token: unique symbol;
    class Nominal<T> { private mark!: T; score = 0 }
    export default [...generic<"age">(), finite<Record<string, number>>(),
      finite<{[token]:number}>(), finite<Nominal<number>>()];`,
  );
  assert.deepEqual(await observed(input), [false, false, false, false, false]);
});

const checkValue = `export function keep<T>(value: Quote<T>): Quote<T> {
  const w = getTypeArg<T>(); return quote { ~{value} satisfies ~{w} };
}`;

test("checked type holes distinguish two imports whose classes have the same name", (t) => {
  const input = project(
    "keep",
    checkValue,
    `
    import {left} from "./left.ts"; import {right} from "./right.ts";
    type Same = ReturnType<typeof right>;
    const first: ReturnType<typeof left> = left();
    console.log(keep(first).value, keep<Same>(right()).value);`,
    {
      "left.ts":
        "export class Same {private mark!: void; value=11} export const left=()=>new Same();",
      "right.ts":
        "export class Same {private mark!: void; value=22} export const right=()=>new Same();",
    },
  );
  const app = buildFixture(t, input.files);
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "11 22");
});

const model =
  "interface Hidden { value: number }; export function read(): Hidden {return {value: 7}}";

test("inspection does not require a printable name for a private type", (t) => {
  const input = project(
    "inspect",
    `
    export function inspect<T>(_v: Quote<T>): Quote<string> {
      return quote { ~{getTypeArg<T>().fields.find(f => f.name === "value")?.kind ?? "missing"} };
    }`,
    `import {read} from "./model.ts"; console.log(inspect(read()));`,
    { "model.ts": model },
  );
  const app = buildFixture(t, input.files);
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "number");
});

function nativeProgram(api: API, main: string, files: [string, string][]) {
  return api.createSnapshot({
    fileSystem: createProjectFileSystem(files),
    createPrograms: [
      {
        rootFiles: [main],
        compilerOptions: {
          strict: true,
          noEmit: true,
          allowImportingTsExtensions: true,
          types: [],
          target: ast.ScriptTarget.ES2022,
          module: ModuleKind.ESNext,
          moduleResolution: ModuleResolutionKind.Bundler,
        },
      },
    ],
  });
}

test("a hidden type hole cannot silently rebind to a structurally identical caller type", async () => {
  const input = project(
    "check",
    `
    export function check<T>(value: Quote<T>): Quote<number> {
      const w = getTypeArg<T>();
      return quote { (() => { const item: ~{w} = ~{value}; void item; return 1; })() };
    }`,
    `import {read} from "./model.ts"; interface Hidden {value:number} export const result = check(read());`,
    { "model.ts": model },
  );
  let main: string;
  try {
    main = (await compileProject(input)).expanded["main.ts"];
  } catch (error) {
    // A checker-verified recipe is welcome. An unavailable one is a located
    // type-hole failure, not a blanket ban on inspecting a private type.
    assert.ok(error instanceof Error);
    assert.match(error.message, /reif|nameable|type (?:hole|splice|witness)/iu);
    assert.match(error.message, /main\.ts:\d+:\d+/u);
    assert.match(error.message, /ops\.tmacro:\d+:\d+/u);
    return;
  }

  // Ordinary assignability would accept the two Hidden interfaces. Ask the
  // native checker which declaration actually owns the emitted annotation.
  using api = new API();
  using snapshot = nativeProgram(api, "/main.ts", [
    ["/main.ts", main],
    ["/model.ts", model],
  ]);
  const { checker, program } = snapshot.getProjects()[0];
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  const source = program.getSourceFile("/main.ts");
  assert.ok(source);
  const hidden = program.getSourceFile("/model.ts")?.statements.find(ast.isInterfaceDeclaration);
  assert.ok(hidden);
  const expected = checker.getSymbolOfDeclaration(hidden);
  assert.ok(expected, "the library's nonexported Hidden has a native symbol");
  const expectedId = expected.id;
  let checked = false;
  function visit(node: ast.Node): void {
    if (
      ast.isCallExpression(node) &&
      ast.isIdentifier(node.expression) &&
      node.expression.text === "read"
    ) {
      let owner: ast.Node | undefined = node.parent;
      while (owner && !ast.isVariableDeclaration(owner)) {
        owner = owner.parent;
      }
      assert.ok(owner?.type, "the checked initializer needs its authored type annotation");
      assert.equal(
        checker.getTypeAtLocation(node).getSymbol()?.id,
        expectedId,
        "the captured read() still denotes the library value",
      );
      assert.equal(
        checker.getTypeFromTypeNode(owner.type).getSymbol()?.id,
        expectedId,
        "a successful type splice must denote the origin, even when a shadow is assignable",
      );
      checked = true;
    }
    node.forEachChild(visit);
  }
  visit(source);
  assert.ok(checked, "the emitted expression still evaluates the captured read()");
});

test("lifting a reflected namespace name as string data is independent of the build root", (t) => {
  const model = "export const answer = 42;";
  const useModel = 'import * as Model from "./model.ts";';
  const input = project(
    "display",
    `
    export function display<T>(_value: Quote<T>): Quote<string> {
      const t = getTypeArg<T>(); return quote { ~{JSON.stringify([t.name, t.syntax])} };
    }`,
    `${useModel} console.log(display(Model));`,
    { "model.ts": model },
  );

  function outputs() {
    const app = buildFixture(t, input.files);
    const built = app.build();
    assert.equal(built.status, 0, built.stderr);
    const run = app.app();
    assert.equal(run.status, 0, run.stderr);
    const expanded = app.expand();
    assert.equal(expanded.status, 0, expanded.stderr);
    assert.ok(run.stdout.includes("Model") || run.stdout.includes("model"), run.stdout);
    assert.ok(!run.stdout.includes(basename(app.root)), run.stdout);
    assert.doesNotMatch(run.stdout, /import\(.*(?:[a-z]:[/\\]|"\/)/iu);
    return {
      root: app.root,
      expanded: expanded.stdout,
      js: readFileSync(join(app.root, "dist", "main.js")),
      result: run.stdout,
    };
  }
  const a = outputs();
  const b = outputs();
  assert.notEqual(a.root, b.root);
  assert.equal(a.expanded, b.expanded);
  assert.deepEqual(a.js, b.js);
  assert.equal(a.result, b.result);

  // Require the negative control to distinguish these very roots. Comparing
  // two checkers that both used "/main.ts" could otherwise pass by accident.
  function withoutDisplaySite(root: string) {
    const main = join(root, "main.ts").replaceAll("\\", "/");
    using api = new API();
    using snapshot = nativeProgram(api, main, [
      [main, useModel + "export default Model;"],
      [join(root, "model.ts").replaceAll("\\", "/"), model],
    ]);
    const { checker, program } = snapshot.getProjects()[0];
    assert.deepEqual(program.getSemanticDiagnostics(), []);
    const exported = program.getSourceFile(main)?.statements.find(ast.isExportAssignment);
    assert.ok(exported);
    return checker.typeToString(checker.getTypeAtLocation(exported.expression));
  }
  assert.notEqual(withoutDisplaySite(a.root), withoutDisplaySite(b.root));
});
