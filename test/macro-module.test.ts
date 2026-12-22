import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareMacroModule } from "../src/macro-module.ts";

const metaImport = 'import * as Reflect from "mprog.ts/meta"; ';
const source = (body: string, result = "number") =>
  metaImport + `export function example(value: number): Reflect.Quote<${result}> { ${body} }`;

test("a module is definition-checked even if the caller never invokes its macro", async () => {
  await assert.rejects(
    prepareMacroModule("bad.tmacro", source("return quote { 'oops' };")),
    /bad\.tmacro.*(?:2322|assignable)/is,
  );
});

test("stage 0 values cannot be referenced naked from generated code", async () => {
  await assert.rejects(
    prepareMacroModule("bad.tmacro", source("return quote { value + 1 };")),
    /stage.*value|value.*stage/is,
  );
});

test("a splice cannot read a generated parameter, even when its primitive type fits", async () => {
  const s = source("return quote { (p: number) => ~{p} };", "(p: number) => number");
  await assert.rejects(prepareMacroModule("param.tmacro", s), /stage.*p|p.*stage/is);
});

test("stage-aware symbol checks distinguish a local shadow and object property names", async () => {
  const s = source("return quote { ((value: number) => ({value}).value + ~{1})(2) };");
  const m = await prepareMacroModule("ok.tmacro", s);
  const out = await m.invoke("example", [99], {});
  assert.match(out, /value\s*[:,}]/);
  assert.doesNotMatch(out, /__splice/);
});

test("macro execution is deferred until invocation; imports do not execute during checking", async () => {
  const s = source("throw Error('only when invoked');");
  const m = await prepareMacroModule("throw.tmacro", s);
  await assert.rejects(async () => await m.invoke("example", [0], {}), /only when invoked/);
});

test("property names inside quotes are not treated as compile-time bindings", async () => {
  await prepareMacroModule("property.tmacro", source("return quote { ({value: 1}).value };"));
});

test("runtime input cannot be forwarded as an arbitrary raw source string", async () => {
  const m = await prepareMacroModule(
    "text.tmacro",
    metaImport + "export function text(v:string): Reflect.Quote<string> { return quote { ~{v} }; }",
  );
  const out = await m.invoke("text", ['one\\"two'], {});
  assert.equal(Function("return (" + out + ")")(), 'one\\"two');
});

test("same-stage nested quotes use the outer lexical binder identity", async () => {
  const m = await prepareMacroModule(
    "nested.tmacro",
    source("return quote { (() => { const temp = 40; return ~{quote { temp + 2 }}; })() };"),
  );
  const out = await m.invoke(
    "example",
    [5],
    {},
    { file: "main.ts", offset: 0, reservedNames: new Set(["temp", "temp$macro1"]) },
  );
  assert.equal(Function("temp", "return " + out)(20), 42);
  assert.doesNotMatch(out, /const temp(?:\s|=)|const temp\$macro1\s*=/);
});

test("a quote that captures a generated binder cannot be extruded even if given the same name", async () => {
  const m = await prepareMacroModule(
    "escape.tmacro",
    source(`
    let fragment: Reflect.Quote<number> = quote { 0 };
    const stash = quote { (() => { const x=123; return ~{(fragment = quote { x }, 0)}; })() };
    return quote { (() => {const x=0; return ~{fragment};})() };
  `),
  );
  assert.throws(() => m.invoke("example", [5], {}), /escaped.*scope/);
});

test("renaming object destructuring and shorthand preserves keys, rest and defaults", async () => {
  const m = await prepareMacroModule(
    "destructure.tmacro",
    source(`
    return quote { (() => { const {foo=2, ...rest}={foo:3,bar:4}; return {foo}.foo+rest.bar; })() };
  `),
  );
  const out = await m.invoke("example", [5], {});
  assert.equal(Function("return " + out)(), 7);
});

test("definition-site globals don't accidentally use unrelated caller bindings", async () => {
  const m = await prepareMacroModule("globals.tmacro", source("return quote {Math.max(1,2)};"));
  const site = {
    file: "main.ts",
    offset: 0,
    reservedNames: new Set(["Math"]),
    shadowedGlobals: new Set(["Math"]),
  };
  assert.throws(() => m.invoke("example", [0], {}, site), /Math.*shadow/);
});

test("intrinsic reflection rewrites do not change a lexical shadow named Reflect", async () => {
  const m = await prepareMacroModule(
    "shadow.tmacro",
    source(`
    function helper(Reflect:{identifier(s:string):number}) { return Reflect.identifier("x"); }
    const n=helper({identifier:()=>42}); return quote { ~{n} };
  `),
  );
  assert.equal(Function("return " + m.invoke("example", [0], {}))(), 42);
});

test("stage diagnostics report lines and UTF-16 columns in the original source", async () => {
  const s = "// 📐\n" + source("return quote {value+2};");
  const column = s.slice(s.indexOf("\n") + 1).indexOf("{value") + 2;
  await assert.rejects(
    prepareMacroModule("utf.tmacro", s),
    new RegExp("utf\\.tmacro:2:" + column + ":"),
  );
});
