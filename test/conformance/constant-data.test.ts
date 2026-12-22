import assert from "node:assert/strict";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import { ConstantAdmissionError, constantValue } from "../../src/compiler-constants.ts";
import { firstProject, requireSourceFile } from "../../src/native-project.ts";
import { createProjectFileSystem } from "../../src/project-filesystem.ts";

interface DataCase {
  readonly title: string;
  readonly expression: string;
  readonly before?: string;
  readonly after?: string;
  readonly errorAt?: string;
  readonly check?: (value: unknown) => void;
}
const eq = (value: unknown) => (actual: unknown) => assert.deepEqual(actual, value);
const cases: readonly DataCase[] = [
  { title: "builtin undefined", expression: "undefined", check: eq(undefined) },
  {
    title: "ambient literal declarations do not initialize application data",
    before: "declare const configured = 11;",
    expression: "configured",
  },
  {
    title: "ordinary aliases cannot smuggle in a declared-only binding",
    before: "declare const configured = 11; const n = configured;",
    expression: "n + 1",
    errorAt: "n",
  },
  {
    title: "await using is not a const declaration, even with null",
    before: "await using value = null;",
    expression: "value",
  },
  {
    title: "following an alias locates failure at its actual use",
    before: "const source = side(); const value = source;",
    expression: "{ item: value }",
    errorAt: "value",
  },
  { title: "void zero", expression: "void 0", check: eq(undefined) },
  {
    title: "a shadowed undefined parameter is not the singleton",
    expression: "undefined",
    before: "function f(undefined: undefined) {",
    after: "}",
  },
  { title: "void is not an evaluator", expression: "void side()" },
  {
    title: "negative zero survives arithmetic",
    expression: "-(4 - 4)",
    check: (v) => assert.ok(Object.is(v, -0)),
  },
  { title: "literal bigint", expression: "-0xF_Fn", check: eq(-255n) },
  { title: "number arithmetic", expression: "(5 * 3 - 7) ** 2 / 8 % 3", check: eq(2) },
  { title: "string concatenation only", expression: '"a" + "b"', check: eq("ab") },
  {
    title: "checked type-only wrappers",
    expression: "((2 satisfies number) as number)!",
    check: eq(2),
  },
  {
    title: "shorthand resolves a dominated const by value",
    expression: "{ flag }",
    before: "const flag = true;",
    check: eq({ flag: true }),
  },
  {
    title: "const aliases cannot expose application object identity",
    expression: "r",
    before: "const r = { x: 1 } as const;",
  },
  {
    title: "cyclic application data is not a constant",
    expression: "r",
    before: "const r: {next?: unknown} = {}; r.next = r;",
  },
  { title: "getter is not data", expression: "{ get x() { return side(); } }" },
  { title: "setter is not data", expression: "{ set x(v: number) {} }" },
  { title: "computed keys are not data properties", expression: '{ ["x"]: 3 }' },
  { title: "methods are not data", expression: "{ x() { return side(); } }" },
  { title: "prototype setter is not data", expression: '{ "__proto__": 2 }' },
  { title: "array holes are not dense values", expression: "[,1]" },
  { title: "object spreads are not data", expression: "{ ...{a: 1} }" },
  { title: "array spreads are not data", expression: "[...[1, 2]]" },
  { title: "overflowing literals", expression: "1e999" },
  { title: "overflowing operator results", expression: "2 ** 1024" },
  {
    title: "nonfinite subexpressions cannot be hidden by later operators",
    expression: "(1 / 0) > 0",
  },
  { title: "NaN is not a constant", expression: "0 / 0" },
  { title: "bitwise binary operators are not admitted", expression: "2 | 1" },
  { title: "bitwise unary operators are not admitted", expression: "~1" },
  { title: "no implicit concatenation coercion", expression: '"a" + 3' },
  { title: "left-to-right lazy conditional", expression: "false ? side() : 4", check: eq(4) },
  {
    title: "shorthand __proto__ is an ordinary own data key, not prototype syntax",
    before: "const __proto__ = 8;",
    expression: "{__proto__}",
    check: (r) => {
      assert.ok(r && typeof r === "object");
      assert.equal(Object.getOwnPropertyDescriptor(r, "__proto__")?.value, 8);
    },
  },
  {
    title: "typed array equality is not primitive equality",
    expression: "([1] as unknown) === ([1] as unknown)",
  },
  {
    title: "typed record equality is not primitive equality",
    expression: "({x:1} as unknown) !== ({x:1} as unknown)",
  },
  {
    title: "interpolated templates are not literals",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: This is the authored source of a native template expression.
    expression: "`x${1 + 1}`",
  },
  { title: "number ordering", expression: "3 >= 2", check: eq(true) },
  { title: "bigint ordering", expression: "3n >= 2n", check: eq(true) },
  { title: "string ordering is not numeric ordering", expression: '"a" < "b"' },
  { title: "strict equality on atoms", expression: '"one" === "one"', check: eq(true) },
  { title: "literal return type is not a pure expression", expression: "side()" },
  {
    title: "function body is a different execution region",
    before: "f(); const n = 3; function f() {",
    expression: "n",
    after: "}",
  },
  {
    title: "same straight-line block",
    before: "function f() { const x = 2; const n = x * 4;",
    expression: "n",
    after: "}",
    check: eq(8),
  },
  {
    title: "same declaration list initializes left to right",
    before: "const x = 2, use = ",
    expression: "x",
    check: eq(2),
  },
];

function operand(file: ast.SourceFile): ast.Expression {
  let answer: ast.Expression | undefined;
  function find(n: ast.Node): void {
    if (
      ast.isCallExpression(n) &&
      ast.isIdentifier(n.expression) &&
      n.expression.text === "observe"
    ) {
      answer = n.arguments[0];
      return;
    }
    n.forEachChild(find);
  }
  find(file);
  assert.ok(answer, "fixture is missing its observation");
  return answer;
}

test("G03: the closed data subset uses native binding identity, not type literals or JS evaluation", async (t) => {
  const files = cases.map((c, i): [string, string] => [
    `/cases/data${i}.ts`,
    [
      '/// <reference lib="esnext.disposable"/>',
      "export {}; declare function side(): 3; declare function observe(x: unknown): void;",
      c.before ?? "",
      `observe(${c.expression});`,
      c.after ?? "",
    ].join("\n"),
  ]);
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem(files),
    createPrograms: [
      {
        rootFiles: files.map(([path]) => path),
        compilerOptions: {
          strict: true,
          target: ast.ScriptTarget.ES2022,
          module: ModuleKind.ESNext,
          types: [],
        },
      },
    ],
  });
  const { program, checker } = firstProject(snapshot);
  assert.deepEqual(
    program.getGlobalDiagnostics().map((d) => d.text),
    [],
  );
  assert.deepEqual(
    program.getSyntacticDiagnostics().map((d) => d.text),
    [],
  );
  assert.deepEqual(
    program.getSemanticDiagnostics().map((d) => d.text),
    [],
  );
  for (const [i, c] of cases.entries()) {
    await t.test(c.title, () => {
      const n = operand(requireSourceFile(program, files[i][0]));
      const admitted = () => constantValue(checker, n);
      if (c.check) {
        c.check(admitted());
      } else {
        if (c.errorAt) {
          assert.throws(
            admitted,
            (error) =>
              error instanceof ConstantAdmissionError && error.node.getText() === c.errorAt,
          );
        } else {
          assert.throws(admitted, /constant|finite|admi|initializ|dominat/iu);
        }
      }
    });
  }
});
