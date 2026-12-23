/** Independent Slice A probes. Use the public reader/checker paths, with native
 * TypeScript (not another tokeniser or printed signatures) as the oracle. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { createFileSystemWithLib } from "typescript/fs";
import { API, ModuleKind } from "typescript/sync";
import { prepareMacroModule } from "../../src/macro-module.ts";
import { firstProject, requireSourceFile } from "../../src/native-project.ts";
import { lowerMacro, type Projection, projectMacro } from "../../src/projection.ts";

const strict = {
  strict: true,
  skipLibCheck: false,
  module: ModuleKind.ESNext,
  target: ts.ScriptTarget.ES2022,
  types: [],
};
const named = 'import type { Quote as Syntax } from "mprog.ts/meta";';
const namespace = 'import * as Meta from "mprog.ts/meta";';

// TS supplies both lexical boundaries and AST shapes, independently of the reader.
// Include spelling at the leaves: two trees of Identifiers can mean different code.
function tree(node: ts.Node): unknown {
  const children: unknown[] = [];
  node.forEachChild((child) => {
    children.push(tree(child));
  });
  return children.length ? [node.kind, children] : [node.kind, node.getText()];
}
function nativeTree(source: string): unknown {
  const file = "/cases/fidelity.ts";
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystemWithLib([[file, source]]),
    createPrograms: [{ rootFiles: [file], compilerOptions: strict }],
  });
  const { program } = firstProject(snapshot);
  assert.deepEqual(
    program.getSyntacticDiagnostics().map((d) => d.text),
    [],
  );
  return tree(requireSourceFile(program, file));
}

// The mapper is free to add private prologues or declarations. Compare the
// actual, contiguous authored region rather than snapshotting helper text.
function authoredSlice(projection: Projection, start: number, length: number): string {
  let first: number | undefined;
  for (let i = 0; i < length; i++) {
    const pos = start + i;
    const span = projection.spans.find(
      (s) => s.sourceStart <= pos && pos < s.sourceStart + s.length,
    );
    assert.ok(span, "unmapped authored UTF-16 offset " + pos);
    const generated = span.generatedStart + pos - span.sourceStart;
    first ??= generated;
    assert.equal(generated, first + i, "noncontiguous mapping inside ordinary TypeScript");
  }
  assert.ok(first !== undefined);
  return projection.text.slice(first, first + length);
}

test("G01: native TS trees and exact UTF-16 input survive macro-looking trivia and tokens", () => {
  const source = [
    "/* 🌱 quote {} */ interface quote { value: number }",
    "const data = { quote: 6 }; data.quote",
    "{}", // property access, followed by a separate statement block via ASI
    'function finished() {} /[quote {}]/u.test("quote {x}");',
    'if (data) {} /[quote {}]/u.test("}");',
    'if (data) /[quote {}]/u.test("}");', // statement after a condition, not division after a call
    'class Done {} /[quote {}]/u.test("}");',
    "const ratio = new (class { get n(){return 4} })().n / /[quote {}]/u.source.length;",
    "const divider = (function () { return 8; })() / data.quote;",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: The fixture exercises a literal escaped substitution and a real one.
    "const raw = `quote { ~{ } \\${ignored} ${divider / 2}`;",
    'const object = { quote() { return "quote { }"; } };',
    "",
  ].join("\r\n");
  const expected = nativeTree(source); // validate the control without the macro reader
  const projected = projectMacro(source);
  assert.deepEqual(projected.diagnostics, []);
  assert.deepEqual(projected.quotes, []);
  const output = authoredSlice(projected, 0, source.length);
  assert.deepEqual(nativeTree(output), expected);
  assert.equal(output, source);
  nativeTree(projected.text);
  assert.deepEqual(nativeTree(lowerMacro(source)), expected);
});

// The following brace belongs to native TS. In neither position is the
// spelling "quote" allowed to consume it: the loop label is not an expression,
// and the class requires a body after its already complete heritage clause.
for (const [label, source] of [
  ["class heritage", "class quote {} class Derived extends quote { value = 1; }"],
  [
    "class expression heritage",
    "const quote = class {}; const D = class extends quote { method() {} };",
  ],
  ["break label", "quote: for (;;) { break quote\n{} }"],
  ["continue label", "quote: for (;;) { continue quote\n{} }"],
] as const) {
  test("G01: native " + label + " named quote is not an island", () => {
    const expected = nativeTree(source);
    const p = projectMacro(source);
    assert.deepEqual(p.diagnostics, []);
    assert.deepEqual(p.quotes, []);
    assert.deepEqual(nativeTree(authoredSlice(p, 0, source.length)), expected);
  });
}

test("G01: quote followed by a line terminator keeps native ASI and the executed block", () => {
  const terminators = ["\n", "\r", "\r\n", "\u2028", "\u2029"];
  const gaps = [...terminators, ...terminators.map((line) => `/*${line}*/`), "// comment\n"];
  const source = [
    "const quote = 0, statements = 0;",
    "function run() {}",
    ...gaps.flatMap((gap) => [`quote${gap}{ run(); }`, `quote${gap}statements${gap}{ run(); }`]),
  ].join("\n");
  const expected = nativeTree(source);
  const p = projectMacro(source);
  assert.deepEqual(
    p.quotes.map((q) => q.start),
    [],
  );
  assert.deepEqual(p.diagnostics, []);
  assert.equal(authoredSlice(p, 0, source.length), source);
  assert.deepEqual(nativeTree(lowerMacro(source)), expected);
});

test("G01: a break on either side of statements leaves invalid syntax to native TypeScript", () => {
  for (const source of ["quote\nstatements { run(); }", "quote statements/*\n*/{ run(); }"]) {
    const file = "/cases/ordinary.ts";
    using api = new API();
    using snapshot = api.createSnapshot({
      fileSystem: createFileSystemWithLib([[file, source]]),
      createPrograms: [{ rootFiles: [file], compilerOptions: strict }],
    });
    const native = firstProject(snapshot).program.getSyntacticDiagnostics();
    assert.notEqual(native.length, 0);
    const p = projectMacro(source);
    assert.deepEqual(p.quotes, []);
    assert.deepEqual(
      p.diagnostics,
      native.map((d) => ({
        start: d.pos,
        length: d.end - d.pos,
        message: `TS${d.code}: ${d.text}`,
      })),
    );
    assert.throws(() => lowerMacro(source), SyntaxError);
  }
});

test("G01: same-line comments are allowed in either opener; their bodies may span lines", () => {
  const source =
    "const q = quote /* expr */ {\n1\n};" +
    "const s = quote /* one */ statements /* two */ {\nrun();\n};";
  const p = projectMacro(source);
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(
    p.quotes.map((q) => q.kind),
    ["expr", "stmt"],
  );
  nativeTree(lowerMacro(source));
});

test("G01: ordinary declarations on both sides of a genuine quote keep native trees and ranges", () => {
  const before = "const r = /[}~{]/u; /* 🌱 */\r\n";
  const active = "export const code = () => quote { ({ result: 42 }) };";
  const after = "\r\nconst obj = { quote(){return 2} }; const answer = obj.quote() / 2;\r\n";
  const p = projectMacro(before + active + after);
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.quotes.length, 1);
  for (const [start, expected] of [
    [0, before],
    [before.length + active.length, after],
  ] as const) {
    const actual = authoredSlice(p, start, expected.length);
    assert.deepEqual(nativeTree(actual), nativeTree(expected));
    assert.equal(actual, expected);
  }
  nativeTree(p.text);
});

test("G01: raw template text is inert but its substitution can contain a genuine quote", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: This is source for the macro reader, not a host template literal.
  const src = "const part = `{ quote {bad} ~{bad} } ${JSON.stringify(quote { ({n: 42}) })}`;";
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(
    p.quotes.map((q) => [src.slice(q.start, q.end), q.kind]),
    [["quote { ({n: 42}) }", "expr"]],
  );
  nativeTree(lowerMacro(src));
});

const shapes = [
  ["quote { fn() }", "expr"],
  ["quote { fn(); /* trailing trivia */ }", "expr"],
  ["quote statements { fn(); }", "stmt"],
  ["quote { a(); b(); }", "stmt"],
  ["quote {}", "stmt"],
  ["quote { value: 3 }", "stmt"],
  ["quote { {value: 3} }", "expr"],
  ["quote { function answer() { return 42; } }", "expr"],
] as const;
for (const [fragment, kind] of shapes) {
  test("G01: native quote shape: " + fragment, () => {
    const src = "const q = " + fragment + ";";
    const p = projectMacro(src);
    assert.deepEqual(p.diagnostics, []);
    assert.deepEqual(
      p.quotes.map((q) => q.kind),
      [kind],
    );
    nativeTree(p.text.slice(0, p.implementationEnd));
    nativeTree(lowerMacro(src));
  });
}

test("G01: only adjacent '~{' splices, including across comments and ASI", () => {
  const src =
    "const q = quote { [~{n}, ~ /* keep */ { valueOf: () => 3 }, ~\n{ valueOf: () => 4 }] };";
  const p = projectMacro(src);
  assert.deepEqual(p.diagnostics, []);
  assert.deepEqual(
    p.quotes.flatMap((q) => q.holes.map((h) => src.slice(h.start, h.end))),
    ["~{n}"],
  );
  nativeTree(p.text.slice(0, p.implementationEnd));
});

for (const fragment of [
  "quote { 1 + }",
  "quote statements { const x = ; }",
  "quote { [1, }",
  "quote { [~{1 +}] }",
  "quote { 1 + ~{const n=1; n} }",
]) {
  test("G01: a native recovery tree is not an executable fragment: " + fragment, () => {
    const src = "export const bad = " + fragment + ";";
    // The editor may provide a useful partial projection. Builds must not produce
    // a runnable transform from an uncertified fragment.
    assert.throws(() => lowerMacro(src), /./);
  });
}

// Type-check the consumer using no macro implementation (and no synthetic
// declaration for Meta). The returned public signature must stand on its own.
// A single positive assignment wouldn't distinguish the correct signature from any.
function checkConsumer(declaration: string, consumer: string) {
  const apiPath = "/cases/macro.d.ts";
  const usePath = "/cases/app.ts";
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystemWithLib([
      [apiPath, declaration],
      [usePath, consumer],
    ]),
    createPrograms: [{ rootFiles: [apiPath, usePath], compilerOptions: strict }],
  });
  const { program } = firstProject(snapshot);
  const diagnostics = [
    ...program.getGlobalDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
  assert.deepEqual(
    diagnostics.map((d) => `TS${d.code}: ${d.text}`),
    [],
  );
}

test("G02: native callers see payloads, generics, literal inference and native data arity", async () => {
  const src = [
    named,
    "type Payload<T> = { readonly value: T };",
    "/** Selects the exact literal passed in the payload. */",
    'export function pick<const T extends string = "x">(item: Syntax<Payload<T>>, count: number = 1, ...labels: string[]): Syntax<T> {',
    "  return quote { (~{item}).value };",
    "}",
  ].join("\n");
  const { shim } = await prepareMacroModule("api.tmacro", src);
  checkConsumer(
    shim,
    [
      'import { pick } from "./macro.js";',
      'const yes: "a" = pick({value:"a"});',
      'pick({value:"b"}, undefined, "first", "second");',
      "// @ts-expect-error literal result is not just any",
      'const wrong: "b" = pick({value:"a"});',
      "// @ts-expect-error syntax payload is constrained",
      "pick({value:1});",
      "// @ts-expect-error data parameter must be numeric",
      'pick({value:"a"}, "two");',
      "// @ts-expect-error rest arguments remain strings",
      'pick({value:"a"}, 3, 9);',
    ].join("\n"),
  );
});

test("G02: checking a namespaced definition and its caller never runs the module initializer", async () => {
  const src = [
    namespace,
    'throw new Error("initializer has actually run");',
    "export function size(n?: number): Meta.Quote<number> { return quote { ~{n ?? 0} }; }",
  ].join("\n");
  const m = await prepareMacroModule("deferred.tmacro", src);
  checkConsumer(m.shim, 'import {size} from "./macro.js"; const n:number=size(); size(3);');
  assert.throws(() => m.invoke("size", [3], {}), /initializer has actually run/); // positive sentinel control
});

test("G02: property keys and a quote-local shadow do not capture build locals; an explicit lift does", async () => {
  const src = [
    named,
    "export function ok(age: number): Syntax<number> {",
    ' const known = Reflect.has({age}, "age");', // genuine JavaScript Reflect, not a meta facade
    " return quote { ((age: {age: number}) => age.age)({age: 40}) + ~{known ? age : 0} };",
    "}",
  ].join("\n");
  const m = await prepareMacroModule("lift.tmacro", src);
  const result = m.invoke("ok", [2], {});
  // The expansion is TypeScript, not necessarily already-runnable JavaScript.
  const file = "/cases/output.cts";
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystemWithLib([[file, `export const value = (${result});`]]),
    createPrograms: [
      { rootFiles: [file], compilerOptions: { ...strict, module: ModuleKind.CommonJS } },
    ],
  });
  const { program } = firstProject(snapshot);
  assert.deepEqual(
    [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()].map((d) => d.text),
    [],
  );
  const { outputFiles, diagnostics } = program.getJavaScriptEmit([file]);
  assert.deepEqual(
    diagnostics.map((d) => d.text),
    [],
  );
  const js = outputFiles.values().next().value?.text;
  assert.ok(js !== undefined, "TypeScript must emit the fixture");
  const exports: { value?: unknown } = {};
  Function("exports", js)(exports);
  assert.equal(exports.value, 42);
});

type Place = { file: string; start: number; length: number };
type Report = Place & { message: string; related?: readonly Place[] };
function reports(error: unknown): Report[] {
  assert.ok(
    typeof error === "object" &&
      error !== null &&
      "diagnostics" in error &&
      Array.isArray(error.diagnostics),
    "definition failures carry original-source diagnostic records: " + String(error),
  );
  return error.diagnostics as Report[];
}

const stageCases = [
  {
    label: "build value in quote",
    params: "age: number",
    payload: "number",
    code: "quote { /*🌱*/age + 1 }",
    ref: "age +",
    bind: "age: number",
    name: "age",
  },
  {
    label: "generated value in splice",
    params: "",
    payload: "(p: {age:number; name:string}) => string",
    code: "quote { (() => { interface Person {age:number; name:string} return (p: Person) => p.name.slice(0, ~{/*🌱*/p.age}); })() }",
    ref: "p.age",
    bind: "p: Person",
    name: "p",
  },
  {
    label: "value-space typeof in generated type",
    params: "input: number",
    payload: "number",
    code: "quote { (0 satisfies typeof /*🌱*/input) }",
    ref: "input)",
    bind: "input: number",
    name: "input",
  },
] as const;
for (const c of stageCases) {
  test(
    "G02: " + c.label + " is located at the original use, with a related declaration",
    async () => {
      const file = "original.tmacro";
      const src = [
        named,
        "/* 📐 */",
        `export function bad(${c.params}): Syntax<${c.payload}> {`,
        " return " + c.code + ";",
        "}",
      ].join("\r\n");
      await assert.rejects(prepareMacroModule(file, src), (err: unknown) => {
        const ds = reports(err);
        const use = src.indexOf(c.ref);
        const decl = src.indexOf(c.bind);
        const d = ds.find((d) => d.start === use && d.length === c.name.length);
        assert.ok(d, JSON.stringify(ds));
        assert.equal(d.file, file);
        assert.match(d.message, /stage|build.time|application/i);
        assert.ok(
          d.related?.some((r) => r.file === file && r.start === decl && r.length === c.name.length),
          "missing original declaration at " + decl + ": " + JSON.stringify(d),
        );
        return true;
      });
    },
  );
}

for (const [label, payload, body, member] of [
  [
    "authored typo inside a quote",
    "string",
    'return quote { /*🌱*/ ("x").toUpperCas() };',
    "toUpperCas",
  ],
  [
    "unmodified JavaScript Reflect",
    "number",
    'const id = /*🌱*/ Reflect.freshIdentifier("n"); return quote { 0 };',
    "freshIdentifier",
  ],
] as const) {
  test("G02: native member error retains its original range: " + label, async () => {
    const file = "member.tmacro";
    const src = [named, `export function typo(): Syntax<${payload}> {`, " " + body, "}"].join(
      "\r\n",
    );
    await assert.rejects(prepareMacroModule(file, src), (err: unknown) => {
      const ds = reports(err);
      assert.ok(
        ds.some(
          (d) =>
            d.file === file &&
            d.start === src.indexOf(member) &&
            d.length === member.length &&
            d.message.includes(member),
        ),
        JSON.stringify(ds),
      );
      return true;
    });
  });
}

const invalidBoundary = [
  [
    "counterfeit local Quote",
    "type Quote<T> = T;",
    "export function bad(x: number): Quote<number> { return x; }",
  ],
  [
    "counterfeit namespace Reflect",
    "namespace Reflect {export type Quote<T> = T}",
    "export function bad(): Reflect.Quote<number> { return 1; }",
  ],
  [
    "indirect syntax input",
    named + "\ntype Alias<T> = Syntax<T>;",
    "export function bad(x: Alias<number>): Syntax<number> { return quote { 1 }; }",
  ],
  [
    "union syntax input",
    named,
    "export function bad(x: Syntax<number> | number): Syntax<number> { return quote { 1 }; }",
  ],
  [
    "optional syntax input",
    named,
    "export function bad(x?: Syntax<number>): Syntax<number> { return quote { 1 }; }",
  ],
  [
    "rest syntax input",
    named,
    "export function bad(...xs: Syntax<number>[]): Syntax<number> { return quote { 1 }; }",
  ],
  [
    "default syntax input",
    named,
    "export function bad(x: Syntax<number> = quote { 1 }): Syntax<number> { return x; }",
  ],
] as const;
for (const [label, prelude, fn] of invalidBoundary) {
  test("G02: unsupported boundary: " + label, async () => {
    const file = "boundary.tmacro";
    const src = prelude + "\n" + fn;
    await assert.rejects(prepareMacroModule(file, src), (err: unknown) => {
      const ds = reports(err);
      assert.ok(
        ds.some(
          (d) =>
            d.file === file &&
            d.start >= src.indexOf("export function") &&
            d.length > 0 &&
            /Quote|syntax|mode|fragment|marker/i.test(d.message),
        ),
        JSON.stringify(ds),
      );
      return true;
    });
  });
}

test("G01/G02: the real CLI preserves ASI while compiling expression and statement quotes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mprog-reader-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  mkdirSync(join(root, "node_modules"));
  symlinkSync(repo, join(root, "node_modules", "mprog.ts"), "junction");
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(root, "reader.tmacro"),
    [
      namespace,
      "const quote = 0; let blocksRun = 0;",
      "quote /*",
      "*/ { blocksRun++; }",
      "export function observed(): Meta.Quote<number> { return quote /* same line */ { ~{blocksRun} }; }",
      "export function plain(n: number): Meta.Quote<number> { return quote { Math.abs(~{n}) }; }",
      "export function semi(n: number): Meta.Quote<number> { return quote { Math.abs(~{n}); /* trailing */ }; }",
      "export function statement(): Meta.Quote<number> {",
      "  return quote { (() => {",
      "    const seen: number[] = [];",
      "    ~{quote statements { seen.push(42); }};",
      "    return seen[0]!;",
      "  })() };",
      "}",
    ].join("\r\n"),
  );
  writeFileSync(
    join(root, "main.ts"),
    [
      'import {plain,semi,statement,observed} from "./reader.tmacro" with {type:"macro"};',
      "console.log(JSON.stringify([plain(-7),semi(-7),statement(),observed()]));",
    ].join("\n"),
  );
  const run = (...args: string[]) =>
    spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", timeout: 30_000 });
  const build = run(
    join(repo, "src/cli.ts"),
    "build",
    "main.ts",
    "--root",
    ".",
    "--out-dir",
    "result",
  );
  assert.equal(build.status, 0, build.error?.message ?? build.stderr);
  const js = readFileSync(join(root, "result/main.js"), "utf8");
  assert.doesNotMatch(js, /mprog\.ts\/meta|reader\.tmacro/);
  const app = run(join(root, "result/main.js"));
  assert.equal(app.status, 0, app.error?.message ?? app.stderr);
  assert.deepEqual(JSON.parse(app.stdout), [7, 7, 42, 1]);
});
