import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import * as definitions from "../src/macro-module.ts";

const file = "author/derived operators.tmacro";
const imports = 'import type { Quote as Code } from "mprog.ts/meta";\r\n';
function wrongStage(source: string, use: number, declaration: number, name: string) {
  assert.throws(
    () => definitions.checkMacroDefinition(file, source),
    (error: unknown) => {
      assert.ok(error instanceof definitions.MacroDefinitionError);
      const diagnostic = error.diagnostics[0];
      assert.equal(diagnostic.code, "MP_STAGE");
      assert.equal(diagnostic.file, file);
      assert.deepEqual([diagnostic.start, diagnostic.length], [use, name.length]);
      assert.equal(diagnostic.related.length, 1);
      const related = diagnostic.related[0];
      assert.equal(related.file, file);
      assert.deepEqual([related.start, related.length], [declaration, name.length]);
      assert.match(error.message, /stage/i);
      assert.doesNotMatch(error.message, /__macro\/check/);
      return true;
    },
  );
}

test("stage 0 value read by emitted syntax: exact UTF-16 use and declaration, including a type query", () => {
  for (const expr of ["n", "0 as typeof n", "({n}).n", "({[n]: 1})[2]"]) {
    const source =
      imports +
      "export function m(n: number): Code<number> { /* 🔎 */ return quote { " +
      expr +
      " }; }";
    wrongStage(
      source,
      source.indexOf(expr, source.indexOf("quote {")) + expr.indexOf("n"),
      source.indexOf("n: number"),
      "n",
    );
  }
});

test("stage 1 parameter cannot enter a splice: point at p and relate it to the quoted declaration", () => {
  const source =
    imports +
    "export function take(): Code<(p: {name:string; age:number}) => string> {\r\n" +
    "  return quote { (p: {name:string; age:number}) => p.name.slice(0, ~{p.age}) };\r\n}";
  wrongStage(source, source.lastIndexOf("p.age"), source.lastIndexOf("p: {"), "p");
});

test("build type parameter is not a target type binder; a quote-local type parameter is", () => {
  const bad = imports + "export function m<T>(): Code<number> {return quote { (0 as T, 2) };}";
  wrongStage(bad, bad.indexOf("T,"), bad.indexOf("<T>") + 1, "T");
  const good =
    imports + "export function m<T>(): Code<number> {return quote { (<T>(v:T) => v)(2) };}";
  definitions.checkMacroDefinition(file, good);
});

test("distinct native symbols with one spelling, member and destructuring keys are not captures", () => {
  const source =
    imports +
    "export function m(n: number): Code<number> { return quote { " +
    "((n: {n:number}) => { const {n: value} = n; return ({n: value}).n; })({n: ~{n}}) }; }";
  definitions.checkMacroDefinition(file, source);
});

test("static check accepts all definitions without evaluating top-level code or macro code", () => {
  const source =
    imports +
    'throw Error("initialized a trusted module during static checking");\n' +
    'export function m(): Code<number> {throw Error("invoked during static checking");}';
  definitions.checkMacroDefinition(file, source);
});

test("definition-only checking works in a process where compiling JS strings is forbidden", () => {
  const moduleURL = new URL("../src/definition.ts", import.meta.url).href;
  const source =
    imports + 'throw Error("initialized"); export function m():Code<number>{return quote { 42 };}';
  const command = `import {checkMacroDefinition} from ${JSON.stringify(moduleURL)};
    checkMacroDefinition("proof.tmacro", ${JSON.stringify(source)});`;
  const child = spawnSync(
    process.execPath,
    ["--disallow-code-generation-from-strings", "--input-type=module", "-e", command],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test("native typing errors in a never-invoked quote retain native code and authored location", () => {
  const source =
    imports + "export function m(): Code<number> { /* 🔎 */ return quote { ({x: 1}).typo }; }";
  assert.throws(
    () => definitions.checkMacroDefinition(file, source),
    (error: unknown) => {
      assert.ok(error instanceof definitions.MacroDefinitionError);
      const d = error.diagnostics.find((d) => d.code === "TS2339");
      assert.ok(d);
      assert.deepEqual([d.file, d.start, d.length], [file, source.indexOf("typo"), 4]);
      return true;
    },
  );
});

test("a counterfeit local or namespace marker does not form a public macro signature", () => {
  for (const header of [
    "type Quote<T> = { readonly source: T };",
    "namespace Reflect { export type Quote<T> = { readonly source: T }; }",
  ]) {
    const ret = header.startsWith("type") ? "Quote" : "Reflect.Quote";
    const source = header + "\nexport function m(): " + ret + "<number> {return {source: 1};}";
    assert.throws(
      () => definitions.checkMacroDefinition(file, source),
      /Quote|public macro|mprog\.ts\/meta/,
    );
  }
});

test("meta intrinsics resolve through a renamed import; identically named members are ordinary JS", async () => {
  const source =
    imports +
    'import { getTypeArg as shapeOf } from "mprog.ts/meta";\n' +
    "export function m<T>(): Code<string> {\n" +
    ' const fake = {getTypeArg: () => "unrelated"}; const t = shapeOf<T>();\n' +
    ' return quote { ~{t.name + ":" + fake.getTypeArg()} };\n}';
  const m = await definitions.prepareMacroModule(file, source);
  const js = m.invoke("m", [], {
    T: {
      name: "string",
      syntax: "string",
      finiteRecord: false,
      kind: "string",
      fields: [],
      members: [],
    },
  });
  assert.equal(Function("return " + js)(), "string:unrelated");
});

test("an ordinary binding can have the same spelling as the private lowering runtime", async () => {
  const source =
    imports + "export function m(__rt: number): Code<number> { return quote { ~{__rt} + ~{1} }; }";
  const m = await definitions.prepareMacroModule(file, source);
  assert.equal(Function("return " + m.invoke("m", [6], {}))(), 7);
});

test("a relocated type witness must see the bindings at the authored type hole", () => {
  const source =
    imports +
    'import {getTypeArg} from "mprog.ts/meta";\n' +
    "export function m<T>(): Code<(p:number)=>unknown> { const p = getTypeArg<T>();\n" +
    " return quote { (p:number) => undefined as unknown as ~{p} }; }";
  wrongStage(source, source.lastIndexOf("p}"), source.lastIndexOf("p:number"), "p");
});

test("the type of the meta namespace cannot turn another JS object into the intrinsic", async () => {
  const source =
    imports +
    'import * as M from "mprog.ts/meta";\n' +
    "export function m<T>(): Code<boolean> {\n" +
    ' const impostor: typeof M = { ...M, getTypeArg() { throw Error("ordinary function"); } };\n' +
    " try { impostor.getTypeArg<T>(); } catch { return quote { true }; } return quote { false }; }";
  const m = await definitions.prepareMacroModule(file, source);
  assert.equal(
    Function(
      "return " +
        m.invoke("m", [], {
          T: {
            name: "string",
            syntax: "string",
            finiteRecord: false,
            kind: "string",
            fields: [],
            members: [],
          },
        }),
    )(),
    true,
  );
});

test("each use of a generated identifier checks its own operand at its own lexical site", () => {
  const source =
    imports +
    'import {freshIdentifier} from "mprog.ts/meta";\n' +
    "export function m(): Code<number> { const id = freshIdentifier();\n" +
    "return quote { (() => { const ~{id} = 1; return ((id:number) => ~{id})(2); })() }; }";
  wrongStage(source, source.lastIndexOf("id}"), source.indexOf("id:number"), "id");
});

test("stage diagnostics do not hide unrelated native diagnostics in the same definition", () => {
  const source =
    imports +
    "export function m(n:number): Code<number> { return quote { n + ({value: 2}).typo }; }";
  assert.throws(
    () => definitions.checkMacroDefinition(file, source),
    (error: unknown) => {
      assert.ok(error instanceof definitions.MacroDefinitionError);
      assert.ok(
        error.diagnostics.some(
          (d) => d.code === "MP_STAGE" && source.slice(d.start, d.start + d.length) === "n",
        ),
      );
      assert.ok(
        error.diagnostics.some(
          (d) => d.code === "TS2339" && source.slice(d.start, d.start + d.length) === "typo",
        ),
      );
      return true;
    },
  );
});

test("new.target keeps the stage of its nearest non-arrow function, through an arrow", async () => {
  const down =
    imports +
    "export function m(): Code<boolean> { return quote { " +
    "(function ctor(){ return (() => ~{!!new.target})(); })() }; }";
  const up = imports + "export function m(): Code<boolean> { return quote { !!new.target }; }";
  for (const [source, owner] of [
    [down, "ctor"],
    [up, "m"],
  ] as const) {
    assert.throws(
      () => definitions.checkMacroDefinition(file, source),
      (error: unknown) => {
        assert.ok(error instanceof definitions.MacroDefinitionError);
        const d = error.diagnostics.find((d) => d.code === "MP_STAGE");
        assert.ok(d);
        assert.deepEqual([d.start, d.length], [source.indexOf("new.target"), "new.target".length]);
        assert.deepEqual(
          d.related.map((r) => source.slice(r.start, r.start + r.length)),
          [owner],
        );
        return true;
      },
    );
  }
  const positive =
    imports +
    "export function m(): Code<boolean> { " +
    "return quote { (function ctor(){return (() => !!new.target)();})() }; }";
  const m = await definitions.prepareMacroModule(file, positive);
  // Renaming the function must not rename the literal 'target' in new.target.
  assert.equal(Function("return " + m.invoke("m", [], {}))(), false);
});

test("referencing a private name across a quote or splice relates the exact #field declaration", () => {
  const outer =
    imports +
    "class C { #x=1; m():Code<boolean> { return quote { #x in {} }; } } " +
    "export function m():Code<boolean> { return new C().m(); }";
  const inner =
    imports +
    "export function m():Code<boolean> { return quote { new class {" +
    " #x=1; yes(){return ~{#x in {}};} }().yes() }; }";
  for (const s of [outer, inner]) {
    wrongStage(s, s.indexOf("#x in"), s.indexOf("#x=1"), "#x");
  }

  // Same spelling, but the inner class owns its own private brand.
  definitions.checkMacroDefinition(
    file,
    imports +
      "class C { #x=1; m():Code<boolean> { return quote { new class {" +
      " #x=2; yes(){return #x in {};} }().yes() }; } } export function m():Code<boolean>{return new C().m();}",
  );
});

test("object shorthand reads the implicit arguments of the same receiver as a bare read", () => {
  const up =
    imports +
    "export function m(a:number):Code<number>{return quote { ({arguments}).arguments.length };}";
  const down =
    imports +
    "export function m():Code<number>{return quote { (function(){return ~{({arguments}).arguments.length}})() };}";
  for (const source of [up, down]) {
    assert.throws(
      () => definitions.checkMacroDefinition(file, source),
      (error: unknown) => {
        assert.ok(error instanceof definitions.MacroDefinitionError);
        const d = error.diagnostics.find((d) => d.code === "MP_STAGE");
        assert.ok(d);
        assert.deepEqual(
          [d.start, d.length],
          [source.indexOf("{arguments}") + 1, "arguments".length],
        );
        return true;
      },
    );
  }
  definitions.checkMacroDefinition(
    file,
    imports +
      "export function m():Code<number>{return quote { " +
      "(function(){return ({arguments}).arguments.length;})() };}",
  );
});

test("an un-named constructor is still the owner of a spliced new.target", () => {
  const source =
    imports +
    "export function m():Code<boolean>{return quote { (function(){return ~{!!new.target}})() };}";
  const owner = source.lastIndexOf("function()");
  assert.throws(
    () => definitions.checkMacroDefinition(file, source),
    (error: unknown) => {
      assert.ok(error instanceof definitions.MacroDefinitionError);
      const d = error.diagnostics.find((d) => d.code === "MP_STAGE");
      assert.ok(d);
      assert.deepEqual([d.start, d.length], [source.indexOf("new.target"), 10]);
      assert.deepEqual(
        d.related.map((r) => [r.start, r.length]),
        [[owner, 8]],
      );
      return true;
    },
  );
});

test("a moved witness sees the private brand of the receiving class, not an outer same-spelling brand", () => {
  const s =
    imports +
    'import type {Type} from "mprog.ts/meta"; class Outer { #x=1; m(t:Type<number>):Code<number> {\n' +
    "return quote { new class { #x=2; value=0 as ~{#x in {} ? t:t}; }().value }; } } " +
    "export function m():Code<number>{return quote { 1 };}";
  wrongStage(s, s.indexOf("#x in"), s.indexOf("#x=2"), "#x");
});

test("a moved operand's qualified typeof uses the value namespace, not the type namespace", () => {
  for (const query of ["typeof v.x", "typeof v.x.toFixed", "typeof v['x']"]) {
    const s =
      imports +
      'import {getTypeArg} from "mprog.ts/meta";\n' +
      "export function m<T>():Code<(v:{x:number})=>unknown> { const v={x:1}; const t=getTypeArg<T>();\n" +
      " return quote { (v:{x:number})=>null as unknown as ~{ (()=>{ type Y=" +
      query +
      "; return t; })() } };}";
    wrongStage(s, s.indexOf(query) + "typeof ".length, s.lastIndexOf("v:{x:"), "v");
  }
  // The quoted *value* Local cannot shadow qualified type Local.Elem, while
  // a qualified query on a free, unshadowed build object is valid.
  definitions.checkMacroDefinition(
    file,
    imports +
      'import {getTypeArg} from "mprog.ts/meta"; namespace Local {export type Elem=number;}\n' +
      " export function m<T>():Code<(Local:number)=>unknown> {const info={x:1}; const t=getTypeArg<T>();\n" +
      "return quote { (Local:number)=>null as unknown as ~{ (()=>{type A=Local.Elem; type B=typeof info.x; return t;})() } };}",
  );
});

test("an any-typed receiver does not erase the lexical identity of its private member", () => {
  const s =
    imports +
    "class Outer { #x=1; m():Code<unknown> {return quote { ({} as any).#x };} } " +
    "export function m():Code<number>{return quote {1};}";
  wrongStage(s, s.indexOf(".#x") + 1, s.indexOf("#x=1"), "#x");
  definitions.checkMacroDefinition(
    file,
    imports +
      "export function m():Code<number>{return quote { " +
      "new class {#x=1; f(){return (this as any).#x as number;} }().f() };}",
  );
});

function expectsReceiver(source: string, use: number, spelling: string, owner: string) {
  assert.throws(
    () => definitions.checkMacroDefinition(file, source),
    (error: unknown) => {
      assert.ok(error instanceof definitions.MacroDefinitionError);
      const d = error.diagnostics.find((d) => d.code === "MP_STAGE" && d.start === use);
      assert.ok(d, error.message);
      assert.equal(d.length, spelling.length);
      assert.deepEqual(
        d.related.map((r) => source.slice(r.start, r.start + r.length)),
        [owner],
      );
      return true;
    },
  );
}

test("a computed object's method, getter and setter names use the surrounding receiver, not the method", () => {
  const build = (template: string) =>
    imports +
    'class B { k="x"; outer():Code<object>{ return quote { ' +
    template +
    " }; } } export function m():Code<object>{return new B().outer();}";
  for (const member of ["[KEY](){}", "get [KEY](){return 1}", "set [KEY](v:number){}"]) {
    const bad = build("({" + member.replace("KEY", "this.k") + "})");
    expectsReceiver(bad, bad.indexOf("this.k"), "this", "outer");
    definitions.checkMacroDefinition(file, build("({" + member.replace("KEY", "~{this.k}") + "})"));
  }
});

test("implicit arguments in a computed name belong to the outer function unless the key creates its own function", () => {
  for (const template of ["({ [KEY](){} })", "class C { get [KEY](){return 1;} }"]) {
    const build = (key: string) =>
      imports +
      "export function m():Code<object>{return quote { " +
      template.replace("KEY", key) +
      " };}";
    const bad = build("(() => arguments.length)()");
    expectsReceiver(bad, bad.indexOf("arguments"), "arguments", "m");
    definitions.checkMacroDefinition(file, build("~{arguments.length}"));
    definitions.checkMacroDefinition(file, build("(function local(){return arguments.length;})()"));
  }
});

test("heritage expressions evaluate before entering the class receiver", () => {
  const build = (base: string) =>
    imports +
    "class B {flag=true; Base=class {}; outer():Code<object>{ " +
    "return quote { class M extends " +
    base +
    " {} }; } } export function m():Code<object>{return new B().outer();}";
  const bad = build("this.Base");
  expectsReceiver(bad, bad.indexOf("this.Base"), "this", "outer");
  definitions.checkMacroDefinition(file, build("(~{this.flag} ? class {} : class {})"));
});

test("computed-name handling leaves ordinary member bodies, defaults and field initializers with their own receiver", () => {
  const build = (body: string) =>
    imports + "export function m():Code<object>{return quote { " + body + " };}";
  const method = build("({method(x=~{arguments.length}){return x;}})");
  expectsReceiver(method, method.indexOf("arguments"), "arguments", "method");
  const field = build("class C { k=1; value=~{this.k}; }");
  expectsReceiver(field, field.indexOf("this.k"), "this", "C");
  definitions.checkMacroDefinition(
    file,
    build("({method(x=arguments.length){return x+arguments.length;}})"),
  );
  definitions.checkMacroDefinition(file, build("class C { k=1; value=this.k; }"));
});

test("an unresolved reference does not mask independent source, contract or stage diagnostics", () => {
  for (const [directive, code] of [
    ['path="./missing-file.d.ts"', "TS6053"],
    ['types="missing-ambient-package"', "TS2688"],
  ]) {
    const source =
      "/// <reference " +
      directive +
      " />\n" +
      imports +
      "export function m(n:number): Code<number> {return quote { n + ({x:1}).typo };}";
    assert.throws(
      () => definitions.checkMacroDefinition(file, source),
      (error: unknown) => {
        assert.ok(error instanceof definitions.MacroDefinitionError);
        assert.ok(
          error.diagnostics.some((d) => d.code === code),
          error.message,
        );
        const target = directive.split('"')[1];
        assert.ok(
          error.diagnostics.some(
            (d) => d.code === "MP_CONTRACT" && source.slice(d.start, d.start + d.length) === target,
          ),
          error.message,
        );
        assert.ok(
          error.diagnostics.some(
            (d) => d.code === "MP_STAGE" && d.start === source.lastIndexOf("n +"),
          ),
          error.message,
        );
        assert.ok(
          error.diagnostics.some((d) => d.code === "TS2339" && d.start === source.indexOf("typo")),
          error.message,
        );
        return true;
      },
    );
  }
});

test("receiver diagnostics in a computed method relate its authored key, not the length of projected helpers", () => {
  const source =
    imports +
    "export function m(key:string):Code<object>{return quote { " +
    "({[~{key}](v=~{arguments.length}){return v;}}) };}";
  expectsReceiver(source, source.indexOf("arguments"), "arguments", "[~{key}]");
});
