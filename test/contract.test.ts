import assert from "node:assert/strict";
import test from "node:test";
import type * as Meta from "mprog.ts/meta";
import * as ast from "typescript/ast";
import { createFileSystemWithLib } from "typescript/fs";
import { API, type Checker, ModuleKind, ModuleResolutionKind, type Program } from "typescript/sync";
import * as ambient from "../src/ambient.ts";
import * as contract from "../src/compiler-shim.ts";
import { checkMacroDefinition } from "../src/definition.ts";
import { MacroDefinitionError } from "../src/definition-diagnostic.ts";
import { transformMacro } from "../src/mapper.ts";
import { firstProject, requireSourceFile } from "../src/native-project.ts";
import type * as Runtime from "../src/runtime.ts";

// The typed build implementation and the installed package must describe the
// same nominal sorts. This is a compile-time assertion, not a structural cast.
type Same<T extends true> = T;
type RuntimeSorts = [
  Runtime.Quote<number>,
  Runtime.Type<number>,
  Runtime.Identifier,
  Runtime.Statements,
];
type PublicSorts = [Meta.Quote<number>, Meta.Type<number>, Meta.Identifier, Meta.Statements];
type _SortParity = Same<
  RuntimeSorts extends PublicSorts ? (PublicSorts extends RuntimeSorts ? true : false) : false
>;

const marker = 'import type { Quote as Code } from "mprog.ts/meta";\n';
const pkg = "/p/node_modules/mprog.ts/meta.d.ts";
const canonical = "/canonical/meta.d.ts";
const definition = "/p/definition.ts";
const caller = "/p/main.ts";
const sig = "/p/signature.d.ts";
const options = {
  strict: true,
  skipLibCheck: false,
  types: [],
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
};

function inProgram(
  files: [string, string][],
  roots: string[],
  inspect: (p: Program, c: Checker) => void,
  extra: { lib?: string[] } = {},
) {
  using api = new API();
  using lease = api.createSnapshot({
    fileSystem: createFileSystemWithLib(files),
    createPrograms: [{ rootFiles: roots, compilerOptions: { ...options, ...extra } }],
  });
  const { program, checker } = firstProject(lease);
  inspect(program, checker);
}

function clean(p: Program) {
  const errors = [...p.getSyntacticDiagnostics(), ...p.getSemanticDiagnostics()];
  assert.deepEqual(
    errors.map((d) => `TS${d.code} ${d.text}`),
    [],
  );
}

/** Only the mapper's declaration-only host signature may be removed. The
 * remaining authored declarations, docs and bytes must equal the real shim. */
function assertCallerView(checked: contract.MacroShim, mapped: string) {
  assert.equal(mapped.slice(0, checked.shim.length), checked.shim);
  let cursor = checked.shim.length;
  const found = new Set<string>();
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [sig, mapped],
    ],
    [sig],
    (program, c) => {
      clean(program);
      const sf = requireSourceFile(program, sig);
      const meta = c.getSymbolAtLocation(requireSourceFile(program, pkg));
      assert.ok(meta);
      const canonical = c.getExportsOfModule(meta).find((s) => s.name === "Quote");
      assert.ok(canonical);
      function payload(type: ast.TypeNode | undefined): string {
        assert.ok(
          type && ast.isImportTypeNode(type) && !type.isTypeOf && type.typeArguments?.length === 1,
        );
        assert.equal(c.getTypeFromTypeNode(type).getSymbol()?.id, canonical?.id);
        return type.typeArguments[0].getText();
      }
      const generics = (parameters: readonly ast.TypeParameterDeclaration[] | undefined) =>
        parameters?.map((p) => p.getText()) ?? [];
      const functions = new Map<string, ast.FunctionDeclaration>();
      for (const statement of sf.statements) {
        if (ast.isFunctionDeclaration(statement) && statement.name && statement.end <= cursor) {
          functions.set(statement.name.text, statement);
        }
      }
      for (const ns of sf.statements.filter((n) => n.end > checked.shim.length)) {
        assert.equal(ns.getStart(), cursor, "only the companion may follow the exact caller shim");
        assert.ok(
          ast.isModuleDeclaration(ns) &&
            ast.isIdentifier(ns.name) &&
            ns.body &&
            ast.isModuleBlock(ns.body),
        );
        const fn = functions.get(ns.name.text);
        assert.ok(fn?.name && Object.hasOwn(checked.parameters, fn.name.text));
        assert.equal(found.has(fn.name.text), false, "exactly one companion per marked export");
        assert.deepEqual(
          ns.getModifiers()?.map((m) => m.kind),
          [ast.SyntaxKind.ExportKeyword, ast.SyntaxKind.DeclareKeyword],
        );
        assert.equal(c.getSymbolAtLocation(ns.name)?.id, c.getSymbolAtLocation(fn.name)?.id);
        const expected = fn.typeParameters?.length
          ? ["$mprog$host", "$mprog$host$at"]
          : ["$mprog$host"];
        assert.deepEqual(
          ns.body.statements.map((d) => ast.isTypeAliasDeclaration(d) && d.name.text),
          expected,
        );
        for (const [j, member] of ns.body.statements.entries()) {
          assert.ok(ast.isTypeAliasDeclaration(member) && ast.isFunctionTypeNode(member.type));
          assert.deepEqual(
            member.getModifiers()?.map((m) => m.kind),
            [ast.SyntaxKind.ExportKeyword],
          );
          assert.deepEqual(generics(member.typeParameters), j ? generics(fn.typeParameters) : []);
          assert.deepEqual(
            generics(member.type.typeParameters),
            j ? [] : generics(fn.typeParameters),
          );
          assert.equal(payload(member.type.type), fn.type?.getText());
          assert.equal(member.type.parameters.length, fn.parameters.length);
          for (const [k, p] of member.type.parameters.entries()) {
            const ordinary: ast.ParameterDeclaration = fn.parameters[k];
            assert.deepEqual(
              [p.name.getText(), !!p.questionToken, !!p.dotDotDotToken],
              [ordinary.name.getText(), !!ordinary.questionToken, !!ordinary.dotDotDotToken],
            );
            assert.equal(
              checked.parameters[fn.name.text][k].mode === "syntax"
                ? payload(p.type)
                : p.type?.getText(),
              ordinary.type?.getText(),
            );
          }
        }
        assert.equal(mapped[ns.end], "\n");
        cursor = ns.end + 1;
        found.add(fn.name.text);
      }
    },
  );
  assert.deepEqual([...found].sort(), Object.keys(checked.parameters).sort());
  assert.equal(cursor, mapped.length);
}

test("editor-only declaration checks reject extra runtime members and a wrong host payload", () => {
  const source = marker + "export function keep<T extends string>(v:Code<T>):Code<T>{return v}";
  const checked = checkMacroDefinition("keep.tmacro", source);
  const valid = transformMacro(source).text;
  assertCallerView(checked, valid);
  const wrong = valid.replace(
    '=>import("mprog.ts/meta").Quote<T>',
    '=>import("mprog.ts/meta").Quote<number>',
  );
  assert.notEqual(wrong, valid);
  for (const changed of [
    wrong,
    valid + "export declare const leaked:number;\n",
    valid.replace("/** @internal */", "export const leaked:number; /** @internal */"),
  ]) {
    assert.throws(() => assertCallerView(checked, changed), assert.AssertionError);
  }
});

test("canonical caller sees payloads, generic constraints, data optionals/rest and predicate results", () => {
  const source =
    marker +
    `import type { Row } from "./types";
type Field<K extends keyof Row> = Row[K];
type InternalOnly = Code<string>;
export function field<K extends keyof Row = "name">(k: K, expr: Code<Field<K>>, digits: number = 2, ...flags: boolean[]): Code<Field<K>> { throw 0 }
export function accepts<X>(x: Code<X | undefined>, note?: string): Code<(value: unknown) => value is X> { throw 0 }
export function mid(x: number = 1, required: Code<number>): Code<number> { throw 0 }`;
  const { shim, names, parameters, typeParams } = contract.makeShim(source);
  assert.deepEqual(typeParams.field, ["K"]);
  assert.deepEqual(
    parameters.field.map((p) => [p.name, p.mode, p.optional, p.rest]),
    [
      ["k", "data", false, false],
      ["expr", "syntax", false, false],
      ["digits", "data", true, false],
      ["flags", "data", false, true],
    ],
  );
  assert.doesNotMatch(shim, /mprog\.ts\/meta|InternalOnly|throw 0/);
  const [field] = names;
  assert.ok(field, "the field export must map back to its declaration");
  assert.equal(source.slice(field.projectedStart, field.projectedStart + field.length), "field");
  assert.equal(shim.slice(field.shimStart, field.shimStart + field.length), "field");
  inProgram(
    [
      [sig, shim],
      ["/p/types.d.ts", "export interface Row { name: string; age: number; }"],
      [
        caller,
        `
    import {field, accepts, mid} from "./signature";
    const name: string = field("name", "Ada");
    const age: number = field("age", 4, undefined, true);
    // @ts-expect-error payload must be a number, not a string
    field("age", "4");
    // @ts-expect-error syntax operand is required
    accepts<string>();
    const pred = accepts<string>(undefined);
    declare const unknown: unknown;
    if (pred(unknown)) unknown.toUpperCase();
    mid(undefined, 2);
    // @ts-expect-error default before required still occupies a positional argument
    mid(2);
  `,
      ],
    ],
    [caller],
    clean,
  );
});

test("named and namespace markers are direct imports, not magic local names", () => {
  const source =
    marker +
    `import type * as M from "mprog.ts/meta";
type Quote<T> = { data: T };
export function example<T>(fake: Quote<T>, a: M.Quote<T>, b: Code<T>): M.Quote<T> { throw 0 }`;
  const { parameters, shim } = contract.makeShim(source);
  assert.deepEqual(
    parameters.example.map((p) => p.mode),
    ["data", "syntax", "syntax"],
  );
  assert.doesNotMatch(shim, /mprog\.ts\/meta/);
  inProgram(
    [
      [sig, shim],
      [caller, `import {example} from "./signature"; const n:number = example({data:1},2,3);`],
    ],
    [caller],
    clean,
  );
});

test("signature documentation keeps author text and puts transport notes on native parameter symbols", () => {
  const source =
    marker +
    `/** Pick the value.
 * @param expr - expression to keep.
 * @param count - repetition count.
 * @deprecated Prefer other().
 */
export function pick(expr: Code<number>, count: number): Code<number> { throw 0 }`;
  const { shim } = contract.makeShim(source);
  inProgram([[sig, shim]], [sig], (p, c) => {
    const fn = requireSourceFile(p, sig).statements.find(ast.isFunctionDeclaration);
    assert.ok(fn?.name, "the signature must include the named function");
    const symbol = c.getSymbolAtLocation(fn.name);
    assert.ok(symbol, "the checker must expose the named function");
    assert.match(symbol.getDocumentationComment(c), /Pick the value/);
    const docs = fn.parameters.map((parameter) => {
      const parameterSymbol = c.getSymbolAtLocation(parameter.name);
      assert.ok(parameterSymbol, "the checker must expose the parameter");
      return parameterSymbol.getDocumentationComment(c);
    });
    assert.match(docs[0], /expression to keep/);
    assert.match(docs[0], /syntax \(unevaluated\)/i);
    assert.match(docs[1], /repetition count/);
    assert.match(docs[1], /constant data/i);
    assert(symbol.getJsDocTags(c).some((t) => t.name === "deprecated"));
  });
});

const bad: [string, string, RegExp][] = [
  [
    "counterfeit",
    "type Quote<T> = { x: T }; export function bad(): Quote<number> { throw 0 }",
    /direct.*Quote|imported.*Quote/i,
  ],
  [
    "wrong import",
    'import type { Quote } from "./other"; export function bad(): Quote<number> { throw 0 }',
    /direct.*Quote|imported.*Quote/i,
  ],
  [
    "shadow",
    marker + "export function bad<Code>(): Code<number> { throw 0 }",
    /direct.*Quote|shadow/i,
  ],
  [
    "private outer",
    marker + "type Q<T> = Code<T>; export function bad(): Q<number> { throw 0 }",
    /direct.*Quote/i,
  ],
  [
    "union formal",
    marker + "export function bad(x: Code<number> | string): Code<number> { throw 0 }",
    /outer|direct|build.only/i,
  ],
  [
    "aliased formal",
    marker + "type C<T> = Code<T>; export function bad(x: C<number>): Code<number> { throw 0 }",
    /outer|direct|build.only/i,
  ],
  [
    "optional syntax",
    marker + "export function bad(x?: Code<number>): Code<number> { throw 0 }",
    /required/i,
  ],
  [
    "default syntax",
    marker + "export function bad(x: Code<number> = null!): Code<number> { throw 0 }",
    /required/i,
  ],
  [
    "rest disguised",
    marker + "export function bad(...x: Code<number>[]): Code<number> { throw 0 }",
    /outer|direct|build.only/i,
  ],
  [
    "nested result",
    marker + "export function bad(): Code<Code<number>[]> { throw 0 }",
    /outer|direct|build.only/i,
  ],
  [
    "constrained brand",
    marker + "export function bad<T extends Code<string>>(): Code<number> { throw 0 }",
    /outer|direct|build.only/i,
  ],
  [
    "default brand",
    marker + "export function bad<T = Code<string>>(): Code<number> { throw 0 }",
    /outer|direct|build.only/i,
  ],
  [
    "default-only annotation",
    marker + "export function bad(n = 1): Code<number> { throw 0 }",
    /explicit/i,
  ],
  [
    "destructured formal",
    marker + "export function bad({n}: {n:number}): Code<number> { throw 0 }",
    /individual|identifier|simple/i,
  ],
  [
    "this formal",
    marker + "export function bad(this: object): Code<number> { throw 0 }",
    /this|receiver/i,
  ],
  [
    "overload",
    marker +
      "export function bad(n:number):Code<number>;export function bad(n:number):Code<number>{throw 0}",
    /overload/i,
  ],
];
for (const [label, input, expected] of bad) {
  test(`invalid ${label} gets a located definition error, never a callable fallback`, () => {
    assert.throws(
      () => contract.makeShim(input),
      (e: Error & { projectedStart?: number; length?: number }) => {
        assert.match(e.message, expected);
        assert.equal(e.name, "MacroContractError");
        assert.ok((e.projectedStart ?? -1) >= 0 && (e.length ?? 0) > 0);
        return true;
      },
    );
  });
}

test("native validation compares marker binding identity, not package spelling", () => {
  const source = marker + "export function f(x: Code<number>): Code<number> { return x }";
  const real = ambient.loadMetaDeclarations();
  for (const counterfeit of [false, true]) {
    const files: [string, string][] = [
      [pkg, counterfeit ? "export interface Quote<T>{ fake: T }" : real],
      [definition, source],
    ];
    if (counterfeit) {
      files.push([canonical, real]);
    }
    inProgram(files, [definition, ...(counterfeit ? [canonical] : [])], (p, c) => {
      clean(p); // TypeScript accepts the structurally consistent counterfeit module, too.
      const check = () =>
        contract.checkMacroContract(
          requireSourceFile(p, definition),
          c,
          requireSourceFile(p, counterfeit ? canonical : pkg),
        );
      if (counterfeit) {
        assert.throws(check, /canonical|identity|imported.*Quote/i);
      } else {
        assert.deepEqual(
          check(),
          contract.makeShim(source),
          "the checked and editor declarations must agree",
        );
      }
    });
  }
});

test("native validation follows an imported payload alias to find hidden build-only types", () => {
  const source =
    marker +
    'import type { Box } from "./types"; export function box(x: Box): Code<number> { throw 0 }';
  const files: [string, string][] = [
    [pkg, ambient.loadMetaDeclarations()],
    [definition, source],
    [
      "/p/types.d.ts",
      'import type { Quote as Q } from "mprog.ts/meta"; export interface Box { nested: readonly Q<number>[] }',
    ],
  ];
  inProgram(files, [definition], (p, c) => {
    clean(p);
    assert.throws(
      () =>
        contract.checkMacroContract(requireSourceFile(p, definition), c, requireSourceFile(p, pkg)),
      /build.only|outer|direct/i,
    );
  });
});

test("installed meta surface exposes exactly six names; hidden nominal keys cannot be imported", () => {
  const expected = [
    "Quote",
    "Statements",
    "Identifier",
    "Type",
    "freshIdentifier",
    "getTypeArg",
  ].sort();
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [
        caller,
        `
    import type { Quote, Identifier, Statements, Type } from "mprog.ts/meta";
    // @ts-expect-error the opaque construction key is private
    import { quote } from "mprog.ts/meta";
    // @ts-expect-error not structural source text
    const notCode: Quote<number> = {source:"42"};
    declare const x: Quote<number>, y: Identifier, z: Statements, t: Type<number>;
    // @ts-expect-error statement fragments are not expression quotes
    const nope: Quote<void> = z;
    // @ts-expect-error identity tokens are not type witnesses
    const alsoNo: Type<number> = y;
    // @ts-expect-error keep native JavaScript Reflect unchanged
    Reflect.getTypeArg();
  `,
      ],
    ],
    [caller],
    (p, c) => {
      const metadata = c.getSymbolOfSourceFile(pkg);
      assert.ok(metadata, "the installed metadata module must resolve");
      assert.deepEqual(
        c
          .getExportsOfModule(metadata)
          .map((s) => s.name)
          .sort(),
        expected,
      );
      clean(p);
    },
  );
});

test("payloads cannot change meaning when a syntax or default formal is projected", () => {
  for (const source of [
    marker + "export function f(x:Code<number>):Code<typeof x>{throw 0}",
    marker + "export function f(y:typeof x, x:Code<number>):Code<number>{throw 0}",
    marker + 'export function f(x: string = ""):Code<typeof x>{throw 0}',
  ]) {
    assert.throws(
      () => contract.makeShim(source),
      /typeof|syntax parameter|projection|build.only/i,
    );
  }
  // A value query on an unchanged data formal keeps its ordinary TS meaning.
  const { shim } = contract.makeShim(
    marker + "export function f<T>(x:T, y: typeof x):Code<typeof x>{throw 0}",
  );
  inProgram(
    [
      [sig, shim],
      [caller, 'import {f} from "./signature"; const r:1=f(1 as const,1 as const);'],
    ],
    [caller],
    clean,
  );
});

test("TS's preferred inline parameter documentation includes the original text AND transport mode", () => {
  const { shim } = contract.makeShim(
    marker +
      "export function f(/** Keep this description. */ x:Code<number>):Code<number>{throw 0}",
  );
  inProgram([[sig, shim]], [sig], (p, c) => {
    const fn = requireSourceFile(p, sig).statements.find(ast.isFunctionDeclaration);
    const parameter = fn?.parameters[0];
    assert.ok(parameter, "the generated signature must retain the first parameter");
    const symbol = c.getSymbolAtLocation(parameter.name);
    assert.ok(symbol, "the parameter must have a native symbol");
    const doc = symbol.getDocumentationComment(c);
    assert.match(doc, /Keep this description/);
    assert.match(doc, /syntax \(unevaluated\)/);
  });
});

test("private nested TS namespaces retain only the type declarations the caller needs", () => {
  const source =
    marker +
    `namespace Schema.Rows {
    export interface Item<T> { value: T }
    const BUILDER_ONLY = (() => { throw new Error("never run"); })();
  }
  namespace Schema {
    export namespace Labels { export type Name = { name: string } }
    export type Selected = Rows.Item<Labels.Name>;
  }
  export function select(x:Code<Schema.Selected>):Code<Schema.Selected>{throw 0}`;
  const { shim } = contract.makeShim(source);
  assert.doesNotMatch(shim, /BUILDER_ONLY|never run/);
  inProgram(
    [
      [sig, shim],
      [
        caller,
        `import {select} from "./signature";
    const name:string=select({value:{name:"Ada"}}).value.name;
    // @ts-expect-error namespace payload still requires name
    select({value:{}});
  `,
      ],
    ],
    [caller],
    clean,
  );
});

test("a local namespace value must not disappear into a dangling public type query", () => {
  for (const query of ["typeof N.config", "typeof N"]) {
    assert.throws(
      () =>
        contract.makeShim(
          marker +
            `namespace N {export const config={name:"Ada"}} export function f():Code<${query}>{throw 0}`,
        ),
      /local value|namespace value|application type/i,
    );
  }
});

for (const [label, declaration, arg, target, callerGuard] of [
  [
    "new global",
    "declare global { interface MacroInput { n:number } }",
    "MacroInput",
    "global",
    "// @ts-expect-error a build module must not define an application global\nlet polluted: MacroInput;",
  ],
  [
    "merged global",
    "declare global { interface Error { reason:string } }",
    "Error",
    "global",
    "// @ts-expect-error a build module must not augment the application's Error\nnew Error().reason;",
  ],
  [
    "module augmentation",
    // Type is a discriminated alias. Exercise a genuine native interface merge.
    'declare module "mprog.ts/meta" { interface Identifier { inventedField:string } }',
    "number",
    '"mprog.ts/meta"',
    '// @ts-expect-error the canonical reflection API has no such field\ntype Leaked = import("mprog.ts/meta").Identifier["inventedField"];',
  ],
] as const) {
  test(`a ${label} cannot change the caller's type environment through either macro view`, () => {
    const prefix = marker + "/* 🌱 */\r\n";
    const source =
      prefix + declaration + `\r\nexport function m(x: ${arg}): Code<string> { throw 0 }`;
    const start = prefix.length + declaration.indexOf(target);
    inProgram(
      [
        [pkg, ambient.loadMetaDeclarations()],
        [definition, source],
      ],
      [definition],
      clean,
    );
    // Native TS deliberately accepts the augmentation above. mprog must not
    // discard it only in the public signature OR leak it from the supplemental.
    const views = transformMacro(source);
    const diagnostics = views.diagnostics ?? [];
    assert(
      diagnostics.some(
        (d) =>
          d.code === 1003 &&
          d.start === start &&
          d.length === target.length &&
          /augment|global scope/i.test(d.messageText),
      ),
      JSON.stringify(diagnostics),
    );
    assert.throws(
      () => checkMacroDefinition("augment.tmacro", source),
      (e: unknown) => {
        assert(e instanceof MacroDefinitionError);
        return e.diagnostics.some(
          (d) =>
            d.code === "MP_CONTRACT" &&
            d.file === "augment.tmacro" &&
            d.start === start &&
            d.length === target.length,
        );
      },
    );
    const files: [string, string][] = [
      [pkg, ambient.loadMetaDeclarations()],
      [sig, views.text],
      [caller, "export {};\n" + callerGuard],
    ];
    for (const [i, view] of (views.supplemental ?? []).entries()) {
      files.push([`/p/implementation${i}.ts`, view.text]);
    }
    // A definition depending on its now-rejected augmentation may itself need
    // repair. Its private diagnostics must not change these caller observations.
    inProgram(
      files,
      files.map(([f]) => f),
      (p) => {
        assert.deepEqual(
          [...p.getSyntacticDiagnostics(), ...p.getSemanticDiagnostics([caller, sig])].map(
            (d) => d.text,
          ),
          [],
        );
      },
    );
  });
}

test("an ordinary namespace named global remains file-local and can supply payload types", () => {
  const source =
    marker +
    "declare namespace global { interface Input { n:number } } export function m(x:global.Input):Code<number>{throw 0}";
  const view = transformMacro(source);
  assert.deepEqual(view.diagnostics, []);
  const checked = checkMacroDefinition("local.tmacro", source);
  assertCallerView(checked, view.text);
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [sig, view.text],
      [
        caller,
        'import {m} from "./signature"; m({n:2});\n// @ts-expect-error namespace Input still requires n\nm({});',
      ],
    ],
    [caller],
    clean,
  );
});

test("rejecting project-wide effects keeps independent native body diagnostics and their exact mappings", () => {
  const source =
    marker +
    [
      'declare global { interface Unwanted { prefix: "🌒" } }',
      'declare module "mprog.ts/meta" { interface Type<T> { alsoUnwanted: number } }',
      "const unaffected: string = 3;",
      "export function m(): Code<string> { throw 0 }",
    ].join("\r\n");
  const views = transformMacro(source);
  assert(views.diagnostics?.some((d) => d.code === 1003));
  const body = views.supplemental?.[0];
  assert(body, "preserve the rest of the editable implementation");
  for (const [v, size, s, count] of body.mappings) {
    assert.equal(
      body.text.slice(v, v + size),
      source.slice(s, s + count),
      "redacted spans are synthetic, never editable",
    );
  }
  const imp = "/p/impl.ts";
  const guards = [
    "export {};",
    "// @ts-expect-error no added global",
    "let unused:Unwanted;",
    "// @ts-expect-error no augmented meta module",
    'type AlsoUnused = import("mprog.ts/meta").Type<number>["alsoUnwanted"];',
  ].join("\n");
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [imp, body.text],
      [sig, views.text],
      [caller, guards],
    ],
    [imp, sig, caller],
    (p) => {
      const errors = [...p.getSyntacticDiagnostics(), ...p.getSemanticDiagnostics()];
      assert.deepEqual(
        errors.map((d) => [d.fileName, d.code]),
        [[imp, 2322]],
      );
      const d = errors[0];
      const mapped = body.mappings.find(([v, n]) => v <= d.pos && d.end <= v + n);
      assert(mapped);
      assert.equal(mapped[2] + d.pos - mapped[0], source.indexOf("unaffected"));
    },
  );
});

for (const [kind, value, globalName, file, contents] of [
  ["path", "./build-env.d.ts", "buildEnv", "/p/build-env.d.ts", "declare const buildEnv: number;"],
  [
    "types",
    "builder-globals",
    "buildGlobals",
    "/p/node_modules/@types/builder-globals/index.d.ts",
    "declare const buildGlobals: number;",
  ],
  ["lib", "dom", "document", undefined, undefined],
] as const) {
  test(`a native triple-slash ${kind} directive cannot change the application's ambient environment`, () => {
    // Even when another comment precedes it ON THE SAME LINE, remove only
    // the native reference comment; preserve its harmless neighbour exactly.
    const retained = "/* 🌱 native header control */ ";
    const directive = `/// <reference ${kind}="${value}" />`;
    const source =
      retained + directive + "\r\n" + marker + "export function m():Code<number>{throw 0}";
    const start = source.indexOf(value, retained.length);
    const guard = `export {};\n// @ts-expect-error application intentionally has no ${globalName}\n${globalName};`;
    const inputs: [string, string][] = [
      [pkg, ambient.loadMetaDeclarations()],
      [caller, guard],
    ];
    if (file) {
      assert.notStrictEqual(contents, undefined);
      inputs.push([file, contents]);
    }
    const impl = "/p/build.ts";
    const small = { lib: ["lib.es2022.d.ts"] };
    // Positive control: TS really follows the directive with this private
    // ambient file/package present but NOT a root, in an ES-only caller.
    inProgram(
      [...inputs, [impl, source]],
      [caller, impl],
      (p) => {
        assert.deepEqual(
          p.getProgramDiagnostics().map((d) => d.code),
          [],
        );
        assert.deepEqual(
          p.getSemanticDiagnostics(caller).map((d) => d.code),
          [2578],
        );
      },
      small,
    );
    const views = transformMacro(source);
    assert(
      views.diagnostics?.some(
        (d) =>
          d.code === 1003 &&
          d.start === start &&
          d.length === value.length &&
          /triple.slash|reference directive/i.test(d.messageText),
      ),
      JSON.stringify(views.diagnostics),
    );
    assert.throws(
      () => checkMacroDefinition("header.tmacro", source),
      (e: unknown) => {
        assert(e instanceof MacroDefinitionError);
        return e.diagnostics.some(
          (d) =>
            d.code === "MP_CONTRACT" &&
            d.file === "header.tmacro" &&
            d.start === start &&
            d.length === value.length,
        );
      },
    );
    const body = views.supplemental?.[0];
    assert(body);
    assert(body.text.startsWith(retained));
    assert.equal(body.text.slice(retained.length, retained.length + directive.length).trim(), "");
    inProgram([...inputs, [sig, views.text], [impl, body.text]], [caller, sig, impl], clean, small);
  });
}

test("directive and augmentation masks coexist, with intact harmless leading and inactive reference comments", () => {
  const first = '// Example only: /// <reference lib="webworker" />\r\n';
  const path = '/// <reference path="./invisible.d.ts" />';
  const lib = '/// <reference lib="dom"/>';
  const source =
    first +
    path +
    "\r\n" +
    lib +
    "\r\n" +
    marker +
    [
      '/// <reference types="inactive-after-import" />',
      "declare global { interface HiddenProjectType {} }",
      "const unrelated: string = 3;",
      "export function f():Code<number>{throw 0}",
    ].join("\r\n");
  const views = transformMacro(source);
  const body = views.supplemental?.[0];
  assert(body);
  for (const token of ["./invisible.d.ts", "dom", "global"]) {
    assert(
      views.diagnostics?.some(
        (d) => d.start === source.indexOf(token) && d.length === token.length,
      ),
      token,
    );
  }
  assert(body.text.startsWith(first));
  assert(body.text.includes('/// <reference types="inactive-after-import" />'));
  const imp = "/p/build.ts";
  const files: [string, string][] = [
    [pkg, ambient.loadMetaDeclarations()],
    ["/p/invisible.d.ts", "declare const invisible: number;"],
    [sig, views.text],
    [imp, body.text],
    [
      caller,
      `
    export {};
    // @ts-expect-error no DOM
    document;
    // @ts-expect-error no file reference
    invisible;
    // @ts-expect-error no global augmentation
    let leak: HiddenProjectType;
  `,
    ],
  ];
  inProgram(
    files,
    [sig, imp, caller],
    (p) => {
      const all = [
        ...p.getProgramDiagnostics(),
        ...p.getSyntacticDiagnostics(),
        ...p.getSemanticDiagnostics(),
      ];
      assert.deepEqual(
        all.map((d) => [d.fileName, d.code]),
        [[imp, 2322]],
      );
      const d = all[0];
      const range = body.mappings.find(([v, n]) => v <= d.pos && d.end <= v + n);
      assert(range);
      assert.equal(range[2] + d.pos - range[0], source.indexOf("unrelated"));
    },
    { lib: ["lib.es2022.d.ts"] },
  );
});

test("strings, ordinary comments and inactive triple-slash spellings are not graph edges", () => {
  const comments = [
    '/** A doc example: /// <reference types="unused" /> */',
    '// /// <reference path="./not-an-edge" />',
    marker.trimEnd(),
    '/// <reference lib="dom" />',
    "const example = '/// <reference path=\"string-only\"/>';",
  ].join("\r\n");
  const source = comments + "\r\nexport function f(): Code<number> { throw 0 }";
  const views = transformMacro(source);
  assert.deepEqual(views.diagnostics, []);
  assert(views.supplemental?.[0]?.text.startsWith(comments));
  assertCallerView(checkMacroDefinition("examples.tmacro", source), views.text);
});

test("the type side of a merged symbol transfers without its private, same-named build value", () => {
  const source =
    marker +
    `interface Person { name: string }
const Person = { builderOnly: true };
type Row = { n: number };
function Row() { return "builderOnly"; }
namespace N { export interface Label { tag: string }; export const Label = "builderOnly"; }
interface Complete extends Person, N.Label { row: Row }
export function echo(x: Code<Complete>): Code<Complete> { return x }
export function direct(x: Code<Person>, y: Code<Row>): Code<N.Label> { throw 0 }`;
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [definition, source],
    ],
    [definition],
    clean,
  );
  const view = transformMacro(source);
  assert.deepEqual(view.diagnostics, []);
  assert.doesNotMatch(view.text, /builderOnly/);
  assertCallerView(checkMacroDefinition("merged.tmacro", source), view.text);
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [sig, view.text],
      [
        caller,
        `import {echo, direct} from "./signature";
    const name: string = echo({name:"Ada",tag:"input",row:{n:1}}).name;
    const tag: string = direct({name:"Ada"},{n:1}).tag;
    // @ts-expect-error retain the real inherited payload requirement
    echo({name:"Ada",row:{n:2}});
    // @ts-expect-error the value-side Person is not the payload
    direct({builderOnly:true},{n:1});
  `,
      ],
    ],
    [caller],
    clean,
  );
});

test("type/value merging does not erase a real value query or a class's nominal identity", () => {
  for (const [prelude, payload] of [
    ['interface Person { name:string } const Person = {tag:"builder"};', "typeof Person"],
    ['type Person = {name:string}; function Person() { return "builder"; }', "typeof Person"],
    ["namespace N {export interface P {name:string}; export const P={v:1};}", "typeof N.P"],
    ["interface Person { name:string } class Person { private nominal!: never }", "Person"],
  ]) {
    const src = marker + prelude + ` export function m(x:Code<${payload}>):Code<number>{throw 0}`;
    assert.throws(() => contract.makeShim(src), /local value|application type/i);
  }
});

const qualifiedShapes = `import type * as M from "mprog.ts/meta";
interface Shape { builderOnly:M.Quote<number> }
namespace Shape {
  export interface Child { value:string }
  export interface Group { hiddenGroupBrand:M.Identifier }
  export namespace Group { export type Leaf = {readonly tag:"leaf"} }
}
interface Payload extends Shape.Child, Shape.Group.Leaf {}
`;

test("a qualified type selects the namespace member, not the prefix's unrelated interface", () => {
  const source =
    qualifiedShapes +
    `export function m(x:M.Quote<Shape.Child>):M.Quote<Shape.Child>{return x}
export function deep(x:M.Quote<Payload>):M.Quote<Payload>{return x}`;
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [definition, source],
    ],
    [definition],
    clean,
  );
  const views = transformMacro(source);
  assert.deepEqual(views.diagnostics, []);
  const checked = checkMacroDefinition("qualified.tmacro", source);
  assertCallerView(checked, views.text);
  assert.doesNotMatch(checked.shim, /builderOnly|hiddenGroupBrand|mprog\.ts\/meta/);
  const body = views.supplemental?.[0];
  assert(body);
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [definition, body.text],
      [sig, checked.shim],
      [
        caller,
        `
    import {m,deep} from "./signature";
    const value:string=m({value:"Ada"}).value;
    const tag:"leaf"=deep({value:"Ada",tag:"leaf"}).tag;
    // @ts-expect-error the member still requires a string
    m({value:12});
    // @ts-expect-error the merged interface is not the payload
    m({builderOnly:123});
    // @ts-expect-error the nested member still requires its tag
    deep({value:"Ada"});
  `,
      ],
    ],
    [caller, definition],
    clean,
  );
});

test("using a merged interface itself still rejects its real build-only field at the boundary", () => {
  for (const selected of ["Shape", "Shape.Group"]) {
    const signature = `export function m(x:M.Quote<${selected}>):M.Quote<number>{throw 0}`;
    const src = qualifiedShapes + signature;
    const start = qualifiedShapes.length + signature.indexOf(selected);
    inProgram(
      [
        [pkg, ambient.loadMetaDeclarations()],
        [definition, src],
      ],
      [definition],
      clean,
    );
    assert(
      transformMacro(src).diagnostics?.some(
        (d) =>
          d.code === 1003 &&
          d.start === start &&
          d.length === selected.length &&
          /build.only/.test(d.messageText),
      ),
    );
    assert.throws(
      () => checkMacroDefinition("direct.tmacro", src),
      (e: unknown) =>
        e instanceof MacroDefinitionError &&
        e.diagnostics.some(
          (d) =>
            d.code === "MP_CONTRACT" &&
            d.start === start &&
            d.length === selected.length &&
            /build.only/.test(d.message),
        ),
    );
  }
});

test("an enum's merged namespace may supply an interface without projecting the local nominal enum", () => {
  const prelude =
    marker + "enum Axis { x } namespace Axis { export interface Label {text:string} } ";
  const source = prelude + "export function m(x:Code<Axis.Label>):Code<Axis.Label>{return x}";
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [definition, source],
    ],
    [definition],
    clean,
  );
  const view = transformMacro(source);
  assert.deepEqual(view.diagnostics, []);
  assertCallerView(checkMacroDefinition("axis.tmacro", source), view.text);
  assert.doesNotMatch(view.text, /enum Axis/);
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [sig, view.text],
      [caller, 'import {m} from "./signature"; const s:string=m({text:"axis"}).text;'],
    ],
    [caller],
    clean,
  );

  for (const payload of ["Axis", "Axis.x", "typeof Axis.x"]) {
    const bad = prelude + `export function n(x:Code<${payload}>):Code<number>{throw 0}`;
    assert.throws(() => contract.makeShim(bad), /local (?:value|enum)|application type/i);
  }
});

test("a file-local import-equals member gets a located workaround rather than a dangling namespace alias", () => {
  const prefix =
    marker +
    "namespace Other { export interface Child {ok:boolean} } namespace Shape { export import Child = Other.Child } ";
  const signature = "export function m(x:Code<Shape.Child>):Code<number>{throw 0}";
  const source = prefix + signature;
  const start = prefix.length + signature.indexOf("Shape.Child");
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [definition, source],
    ],
    [definition],
    clean,
  );
  const d = transformMacro(source).diagnostics?.find(
    (d) => d.code === 1003 && d.start === start && d.length === "Shape.Child".length,
  );
  assert(d);
  assert.match(d.messageText, /import.equals|import =/i);
  assert.match(d.messageText, /type alias|export type/i);
  assert.throws(
    () => checkMacroDefinition("alias.tmacro", source),
    (e: unknown) =>
      e instanceof MacroDefinitionError &&
      e.diagnostics.some(
        (d) => d.code === "MP_CONTRACT" && d.start === start && d.length === "Shape.Child".length,
      ),
  );
  const repaired = source.replace(
    "export import Child = Other.Child",
    "export type Child = Other.Child",
  );
  const view = transformMacro(repaired);
  assert.deepEqual(view.diagnostics, []);
  assertCallerView(checkMacroDefinition("alias.tmacro", repaired), view.text);
  inProgram(
    [
      [pkg, ambient.loadMetaDeclarations()],
      [sig, view.text],
      [caller, 'import {m} from "./signature"; m({ok:true});'],
    ],
    [caller],
    clean,
  );
});
