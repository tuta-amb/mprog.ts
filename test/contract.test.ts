import assert from "node:assert/strict";
import test from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind, type Checker, type Program } from "typescript/sync";
import { createFileSystemWithLib } from "typescript/fs";
import * as contract from "../src/compiler-shim.ts";
import * as ambient from "../src/ambient.ts";
import { transformMacro } from "../src/mapper.ts";
import { checkMacroDefinition } from "../src/definition.ts";
import { MacroDefinitionError } from "../src/definition-diagnostic.ts";
import type * as Runtime from "../src/runtime.ts";
import type * as Meta from "mprog.ts/meta";

// The typed build implementation and the installed package must describe the
// same nominal sorts. This is a compile-time assertion, not a structural cast.
type Same<T extends true> = T;
type RuntimeSorts = [Runtime.Quote<number>, Runtime.Type<number>, Runtime.Identifier, Runtime.Statements];
type PublicSorts = [Meta.Quote<number>, Meta.Type<number>, Meta.Identifier, Meta.Statements];
type _SortParity = Same<RuntimeSorts extends PublicSorts ? PublicSorts extends RuntimeSorts ? true : false : false>;

const marker = 'import type { Quote as Code } from "mprog.ts/meta";\n';
const pkg = "/p/node_modules/mprog.ts/meta.d.ts";
const canonical = "/canonical/meta.d.ts";
const definition = "/p/definition.ts";
const caller = "/p/main.ts";
const sig = "/p/signature.d.ts";
const options = { strict: true, skipLibCheck: false, types: [], module: ModuleKind.ESNext, moduleResolution: ModuleResolutionKind.Bundler };

function inProgram(files: [string, string][], roots: string[], inspect: (p: Program, c: Checker) => void) {
  using api = new API();
  using lease = api.createSnapshot({ fileSystem: createFileSystemWithLib(files), createPrograms: [{ rootFiles: roots, compilerOptions: options }] });
  const { program, checker } = lease.getProjects()[0]!;
  inspect(program, checker);
}

function clean(p: Program) {
  const errors = [...p.getSyntacticDiagnostics(), ...p.getSemanticDiagnostics()];
  assert.deepEqual(errors.map(d => `TS${d.code} ${d.text}`), []);
}

test("canonical caller sees payloads, generic constraints, data optionals/rest and predicate results", () => {
  const source = marker + `import type { Row } from "./types";
type Field<K extends keyof Row> = Row[K];
type InternalOnly = Code<string>;
export function field<K extends keyof Row = "name">(k: K, expr: Code<Field<K>>, digits: number = 2, ...flags: boolean[]): Code<Field<K>> { throw 0 }
export function accepts<X>(x: Code<X | undefined>, note?: string): Code<(value: unknown) => value is X> { throw 0 }
export function mid(x: number = 1, required: Code<number>): Code<number> { throw 0 }`;
  const { shim, names, parameters, typeParams } = contract.makeShim(source);
  assert.deepEqual(typeParams.field, ["K"]);
  assert.deepEqual(parameters.field.map(p => [p.name, p.mode, p.optional, p.rest]), [
    ["k","data",false,false],["expr","syntax",false,false],["digits","data",true,false],["flags","data",false,true],
  ]);
  assert.doesNotMatch(shim, /mprog\.ts\/meta|InternalOnly|throw 0/);
  assert.equal(source.slice(names[0]!.projectedStart, names[0]!.projectedStart + names[0]!.length), "field");
  assert.equal(shim.slice(names[0]!.shimStart, names[0]!.shimStart + names[0]!.length), "field");
  inProgram([[sig,shim],["/p/types.d.ts","export interface Row { name: string; age: number; }"],[caller,`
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
  `]], [caller], clean);
});

test("named and namespace markers are direct imports, not magic local names", () => {
  const source = marker + `import type * as M from "mprog.ts/meta";
type Quote<T> = { data: T };
export function example<T>(fake: Quote<T>, a: M.Quote<T>, b: Code<T>): M.Quote<T> { throw 0 }`;
  const { parameters, shim } = contract.makeShim(source);
  assert.deepEqual(parameters.example.map(p => p.mode), ["data","syntax","syntax"]);
  assert.doesNotMatch(shim, /mprog\.ts\/meta/);
  inProgram([[sig,shim],[caller,`import {example} from "./signature"; const n:number = example({data:1},2,3);`]], [caller], clean);
});

test("signature documentation keeps author text and puts transport notes on native parameter symbols", () => {
  const source = marker + `/** Pick the value.
 * @param expr - expression to keep.
 * @param count - repetition count.
 * @deprecated Prefer other().
 */
export function pick(expr: Code<number>, count: number): Code<number> { throw 0 }`;
  const { shim } = contract.makeShim(source);
  inProgram([[sig,shim]], [sig], (p,c) => {
    const fn = p.getSourceFile(sig)!.statements.find(ast.isFunctionDeclaration)!;
    assert.match(c.getSymbolAtLocation(fn.name!)!.getDocumentationComment(c), /Pick the value/);
    const docs = fn.parameters.map(p => c.getSymbolAtLocation(p.name)!.getDocumentationComment(c));
    assert.match(docs[0]!, /expression to keep/);
    assert.match(docs[0]!, /syntax \(unevaluated\)/i);
    assert.match(docs[1]!, /repetition count/);
    assert.match(docs[1]!, /constant data/i);
    assert(c.getSymbolAtLocation(fn.name!)!.getJsDocTags(c).some(t=>t.name === "deprecated"));
  });
});

const bad: [string,string, RegExp][] = [
  ["counterfeit", "type Quote<T> = { x: T }; export function bad(): Quote<number> { throw 0 }", /direct.*Quote|imported.*Quote/i],
  ["wrong import", 'import type { Quote } from "./other"; export function bad(): Quote<number> { throw 0 }', /direct.*Quote|imported.*Quote/i],
  ["shadow", marker + "export function bad<Code>(): Code<number> { throw 0 }", /direct.*Quote|shadow/i],
  ["private outer", marker + "type Q<T> = Code<T>; export function bad(): Q<number> { throw 0 }", /direct.*Quote/i],
  ["union formal", marker + "export function bad(x: Code<number> | string): Code<number> { throw 0 }", /outer|direct|build.only/i],
  ["aliased formal", marker + "type C<T> = Code<T>; export function bad(x: C<number>): Code<number> { throw 0 }", /outer|direct|build.only/i],
  ["optional syntax", marker + "export function bad(x?: Code<number>): Code<number> { throw 0 }", /required/i],
  ["default syntax", marker + "export function bad(x: Code<number> = null!): Code<number> { throw 0 }", /required/i],
  ["rest disguised", marker + "export function bad(...x: Code<number>[]): Code<number> { throw 0 }", /outer|direct|build.only/i],
  ["nested result", marker + "export function bad(): Code<Code<number>[]> { throw 0 }", /outer|direct|build.only/i],
  ["constrained brand", marker + "export function bad<T extends Code<string>>(): Code<number> { throw 0 }", /outer|direct|build.only/i],
  ["default brand", marker + "export function bad<T = Code<string>>(): Code<number> { throw 0 }", /outer|direct|build.only/i],
  ["default-only annotation", marker + "export function bad(n = 1): Code<number> { throw 0 }", /explicit/i],
  ["destructured formal", marker + "export function bad({n}: {n:number}): Code<number> { throw 0 }", /individual|identifier|simple/i],
  ["this formal", marker + "export function bad(this: object): Code<number> { throw 0 }", /this|receiver/i],
  ["overload", marker + "export function bad(n:number):Code<number>;export function bad(n:number):Code<number>{throw 0}", /overload/i],
];
for (const [label, input, expected] of bad) {
  test(`invalid ${label} gets a located definition error, never a callable fallback`, () => {
    assert.throws(() => contract.makeShim(input), (e: Error & {projectedStart?:number;length?:number}) =>
      (assert.match(e.message,expected), assert.equal(e.name,"MacroContractError"),
       assert((e.projectedStart ?? -1) >= 0 && (e.length ?? 0) > 0), true));
  });
}

test("native validation compares marker binding identity, not package spelling", () => {
  const source = marker + "export function f(x: Code<number>): Code<number> { return x }";
  const real = ambient.loadMetaDeclarations();
  for (const counterfeit of [false,true]) {
    const files: [string,string][] = [[pkg, counterfeit ? "export interface Quote<T>{ fake: T }" : real],[definition,source]];
    if (counterfeit) files.push([canonical,real]);
    inProgram(files, [definition, ...(counterfeit ? [canonical] : [])], (p,c) => {
      clean(p); // TypeScript accepts the structurally consistent counterfeit module, too.
      const check = () => contract.checkMacroContract(p.getSourceFile(definition)!, c, p.getSourceFile(counterfeit ? canonical : pkg)!);
      if (counterfeit) assert.throws(check, /canonical|identity|imported.*Quote/i);
      else assert.deepEqual(check(), contract.makeShim(source), "the checked and editor declarations must agree");
    });
  }
});

test("native validation follows an imported payload alias to find hidden build-only types", () => {
  const source = marker + 'import type { Box } from "./types"; export function box(x: Box): Code<number> { throw 0 }';
  const files: [string,string][] = [[pkg,ambient.loadMetaDeclarations()],[definition,source],["/p/types.d.ts",
    'import type { Quote as Q } from "mprog.ts/meta"; export interface Box { nested: readonly Q<number>[] }']];
  inProgram(files, [definition], (p,c) => {
    clean(p);
    assert.throws(() => contract.checkMacroContract(p.getSourceFile(definition)!, c, p.getSourceFile(pkg)!), /build.only|outer|direct/i);
  });
});

test("installed meta surface exposes exactly six names; hidden nominal keys cannot be imported", () => {
  const expected = ["Quote","Statements","Identifier","Type","freshIdentifier","getTypeArg"].sort();
  inProgram([[pkg,ambient.loadMetaDeclarations()],[caller,`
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
  `]], [caller], (p,c) => {
    assert.deepEqual(c.getExportsOfModule(c.getSymbolOfSourceFile(pkg)!).map(s=>s.name).sort(),expected);
    clean(p);
  });
});

test("payloads cannot change meaning when a syntax or default formal is projected", () => {
  for (const source of [
    marker + "export function f(x:Code<number>):Code<typeof x>{throw 0}",
    marker + "export function f(y:typeof x, x:Code<number>):Code<number>{throw 0}",
    marker + 'export function f(x: string = ""):Code<typeof x>{throw 0}',
  ]) {
    assert.throws(() => contract.makeShim(source), /typeof|syntax parameter|projection|build.only/i);
  }
  // A value query on an unchanged data formal keeps its ordinary TS meaning.
  const {shim} = contract.makeShim(marker + "export function f<T>(x:T, y: typeof x):Code<typeof x>{throw 0}");
  inProgram([[sig,shim],[caller,'import {f} from "./signature"; const r:1=f(1 as const,1 as const);']], [caller], clean);
});

test("TS's preferred inline parameter documentation includes the original text AND transport mode", () => {
  const {shim} = contract.makeShim(marker + "export function f(/** Keep this description. */ x:Code<number>):Code<number>{throw 0}");
  inProgram([[sig,shim]], [sig], (p,c) => {
    const fn = p.getSourceFile(sig)!.statements.find(ast.isFunctionDeclaration)!;
    const doc = c.getSymbolAtLocation(fn.parameters[0]!.name)!.getDocumentationComment(c);
    assert.match(doc,/Keep this description/);
    assert.match(doc,/syntax \(unevaluated\)/);
  });
});

test("private nested TS namespaces retain only the type declarations the caller needs", () => {
  const source = marker + `namespace Schema.Rows {
    export interface Item<T> { value: T }
    const BUILDER_ONLY = (() => { throw new Error("never run"); })();
  }
  namespace Schema {
    export namespace Labels { export type Name = { name: string } }
    export type Selected = Rows.Item<Labels.Name>;
  }
  export function select(x:Code<Schema.Selected>):Code<Schema.Selected>{throw 0}`;
  const {shim} = contract.makeShim(source);
  assert.doesNotMatch(shim, /BUILDER_ONLY|never run/);
  inProgram([[sig,shim],[caller,`import {select} from "./signature";
    const name:string=select({value:{name:"Ada"}}).value.name;
    // @ts-expect-error namespace payload still requires name
    select({value:{}});
  `]], [caller], clean);
});

test("a local namespace value must not disappear into a dangling public type query", () => {
  for (const query of ["typeof N.config", "typeof N"]) {
    assert.throws(() => contract.makeShim(marker + `namespace N {export const config={name:"Ada"}} export function f():Code<${query}>{throw 0}`),
      /local value|namespace value|application type/i);
  }
});

for (const [label, declaration, arg, target, callerGuard] of [
  ["new global", "declare global { interface MacroInput { n:number } }", "MacroInput", "global",
    "// @ts-expect-error a build module must not define an application global\nlet polluted: MacroInput;"],
  ["merged global", "declare global { interface Error { reason:string } }", "Error", "global",
    "// @ts-expect-error a build module must not augment the application's Error\nnew Error().reason;"],
  ["module augmentation", 'declare module "mprog.ts/meta" { interface Type<T> { inventedField:string } }', "number", '"mprog.ts/meta"',
    '// @ts-expect-error the canonical reflection API has no such field\ntype Leaked = import("mprog.ts/meta").Type<number>["inventedField"];'],
] as const) {
  test(`a ${label} cannot change the caller's type environment through either macro view`, () => {
    const prefix = marker + "/* 🌱 */\r\n";
    const source = prefix + declaration + `\r\nexport function m(x: ${arg}): Code<string> { throw 0 }`;
    const start = prefix.length + declaration.indexOf(target);
    inProgram([[pkg,ambient.loadMetaDeclarations()],[definition,source]], [definition], clean);
    // Native TS deliberately accepts the augmentation above. mprog must not
    // discard it only in the public signature OR leak it from the supplemental.
    const views = transformMacro(source);
    const diagnostics = views.diagnostics ?? [];
    assert(diagnostics.some(d => d.code === 1003 && d.start === start && d.length === target.length &&
      /augment|global scope/i.test(d.messageText)), JSON.stringify(diagnostics));
    assert.throws(() => checkMacroDefinition("augment.tmacro", source), (e: unknown) => {
      assert(e instanceof MacroDefinitionError);
      return e.diagnostics.some(d => d.code === "MP_CONTRACT" && d.file === "augment.tmacro" &&
        d.start === start && d.length === target.length);
    });
    const files: [string,string][] = [[pkg,ambient.loadMetaDeclarations()],[sig,views.text],[caller,"export {};\n"+callerGuard]];
    (views.supplemental ?? []).forEach((v,i) => files.push([`/p/implementation${i}.ts`, v.text]));
    // A definition depending on its now-rejected augmentation may itself need
    // repair. Its private diagnostics must not change these caller observations.
    inProgram(files, files.map(([f]) => f), p => {
      assert.deepEqual([...p.getSyntacticDiagnostics(), ...p.getSemanticDiagnostics([caller, sig])].map(d=>d.text), []);
    });
  });
}

test("an ordinary namespace named global remains file-local and can supply payload types", () => {
  const source = marker + 'declare namespace global { interface Input { n:number } } export function m(x:global.Input):Code<number>{throw 0}';
  const view = transformMacro(source);
  assert.deepEqual(view.diagnostics, []);
  const checked = checkMacroDefinition("local.tmacro", source);
  assert.equal(checked.shim, view.text);
  inProgram([[sig,view.text],[caller,'import {m} from "./signature"; m({n:2});\n// @ts-expect-error namespace Input still requires n\nm({});']], [caller], clean);
});

test("rejecting project-wide effects keeps independent native body diagnostics and their exact mappings", () => {
  const source = marker + [
    'declare global { interface Unwanted { prefix: "🌒" } }',
    'declare module "mprog.ts/meta" { interface Type<T> { alsoUnwanted: number } }',
    'const unaffected: string = 3;',
    'export function m(): Code<string> { throw 0 }',
  ].join("\r\n");
  const views = transformMacro(source);
  assert(views.diagnostics?.some(d=>d.code === 1003));
  const body = views.supplemental?.[0];
  assert(body, "preserve the rest of the editable implementation");
  for (const [v, size, s, count] of body.mappings) {
    assert.equal(body.text.slice(v,v+size), source.slice(s,s+count), "redacted spans are synthetic, never editable");
  }
  const imp = "/p/impl.ts";
  const guards = [
    "export {};",
    "// @ts-expect-error no added global",
    "let unused:Unwanted;",
    "// @ts-expect-error no augmented meta module",
    'type AlsoUnused = import("mprog.ts/meta").Type<number>["alsoUnwanted"];',
  ].join("\n");
  inProgram([[pkg,ambient.loadMetaDeclarations()],[imp,body.text],[sig,views.text],[caller,guards]], [imp,sig,caller], p => {
    const errors = [...p.getSyntacticDiagnostics(), ...p.getSemanticDiagnostics()];
    assert.deepEqual(errors.map(d=>[d.fileName,d.code]),[[imp,2322]]);
    const d = errors[0]!;
    const mapped = body.mappings.find(([v,n])=>v<=d.pos && d.end<=v+n);
    assert(mapped);
    assert.equal(mapped[2] + d.pos - mapped[0], source.indexOf("unaffected"));
  });
});
