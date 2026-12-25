import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../../src/compiler.ts";

const compile = (body: string, signature = "number") =>
  compileProject({
    entry: "app.ts",
    files: {
      "m.tmacro": `import type {Quote} from "mprog.ts/meta";
      export function make(): Quote<${signature}> { ${body} }`,
      "app.ts": 'import {make} from "./m.tmacro" with {type:"macro"}; export default make();',
    },
  });

async function result(body: string) {
  const { js } = await compile(body);
  return (await import(`data:text/javascript,${encodeURIComponent(js["app.js"])}`)).default;
}

test("a generated statement splice accepts one expression and evaluates it exactly once", async () => {
  assert.equal(
    await result(`
    return quote { (() => { let n = 0; ~{quote { ++n }}; return n; })() };`),
    1,
  );
});

test("an ASI-terminated statement before a spliced leading call cannot absorb that call", async () => {
  const body = `
    return quote { (() => {
      const a: number[] = [];
      a.push(1) // no semicolon on purpose
      ~{quote statements { (() => a.push(2))() }}
      return a.join("");
    })() };`;
  const { js } = await compile(body, "string");
  assert.equal(
    (await import(`data:text/javascript,${encodeURIComponent(js["app.js"])}`)).default,
    "12",
  );
});

test("an inserted statement list preserves the complete native directive prologue", async () => {
  const body = `
    const first = quote statements { "first"; };
    const second = quote statements { "use strict"; };
    return quote { (n = 42) => { ~{[first, second]}; return n; } };`;
  // A native function with a default parameter and a use-strict directive is
  // invalid. A stray empty statement between directives would hide the error.
  await assert.rejects(compile(body, "(n?: number) => number"), /1346|use strict.*non-simple/i);
});

test("an empty list and its placeholder semicolon do not end a directive prologue", async () => {
  const body = `
    return quote { (n = 42) => { ~{[]}; "use strict"; return n; } };`;
  await assert.rejects(compile(body, "(n?: number) => number"), /1346|use strict.*non-simple/i);
});

test("a free return cannot change its target to a function at the insertion site", async () => {
  const body = `
    const inner = quote statements { return 17; };
    return quote { (() => { ~{inner}; return 42; })() };`;
  await assert.rejects(compile(body), /m\.tmacro.*MP_STAGE.*return/is);
  assert.equal(await result(`return quote { (() => { return 42; })() };`), 42);
});

test("a statement starting with an expression hole is not itself a statement splice", async () => {
  assert.equal(
    await result(`
    return quote { (() => {
      let value = 1;
      ~{quote { value }} + (value += 2)
      ~{quote statements { (() => value *= 3)() }}
      return value;
    })() };`),
    9,
  );
});

test("an authored empty statement still ends a native directive prologue", async () => {
  const { js } = await compile(
    `
    return quote { (n = 42) => { ~{[]}; ; "use strict"; return n; } };`,
    "(n?: number) => number",
  );
  assert.equal(
    (await import(`data:text/javascript,${encodeURIComponent(js["app.js"])}`)).default(),
    42,
  );
});

test("an expression in a nested statement quote uses its immediate native statement context", async () => {
  assert.equal(
    await result(`
    return quote { (() => { let n = 0; ~{quote statements { ~{quote { ++n }}; }}; return n; })() };`),
    1,
  );
});
