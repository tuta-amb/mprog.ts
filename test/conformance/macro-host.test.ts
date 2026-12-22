import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../../src/compiler.ts";
import { prepareMacroModule } from "../../src/macro-module.ts";

const meta = 'import type { Quote } from "mprog.ts/meta";';
const readValue = (source: string) => Function(`"use strict"; return ${source}`)();

test("macro locals and exports have their authored bindings, not CommonJS host bindings", async () => {
  for (const name of ["exports", "Object", "__proto__"]) {
    const module = await prepareMacroModule(
      "names.tmacro",
      `${meta}
      const __rt = 40;
      export function ${name}(): Quote<number> { return quote { ~{__rt + 2} }; }`,
    );
    assert.equal(readValue(module.invoke(name, [], {})), 42, name);
  }
});

test("a checked but unused module never initializes, including when it shadows host names", async () => {
  await prepareMacroModule(
    "unused.tmacro",
    `${meta}
    const exports = 41;
    throw new Error("must not initialize");
    export function unused(): Quote<number> { return quote { ~{exports + 1} }; }`,
  );
});

test("builder state is shared by its calls, but never by distinct builds", async () => {
  const input = {
    entry: "main.ts",
    files: {
      "seq.tmacro": `${meta}
        let calls = 0;
        export function tick(): Quote<number> { return quote { ~{++calls} }; }
        export function strict(): Quote<boolean> {
          const value = (function (this: unknown) { return this === undefined; })();
          return quote { ~{value} };
        }`,
      "main.ts": `
        import { tick, strict } from "./seq.tmacro" with { type: "macro" };
        export default [tick(), tick(), strict()];`,
    },
  };
  for (let build = 0; build < 2; build++) {
    const { js } = await compileProject(input);
    const result = await import(
      `data:text/javascript,${encodeURIComponent(js["main.js"])}#${build}`
    );
    assert.deepEqual(result.default, [1, 2, true]);
  }
});
