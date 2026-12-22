import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../../src/compiler.ts";

function expand(body: string, result: string, caller: string) {
  return compileProject({
    entry: "app.ts",
    files: {
      "make.tmacro": `import type { Quote } from "mprog.ts/meta";
      export function make(): Quote<${result}> { return quote { ${body} }; }`,
      "app.ts": `import { make } from "./make.tmacro" with { type: "macro" };
${caller}`,
    },
  });
}

for (const [global, quote, parameter] of [
  ["undefined", "undefined === void 0", "undefined: number"],
  ["globalThis", "globalThis.Math.abs(-42) === 42", "globalThis: typeof Math"],
] as const) {
  test(`a captured definition-site ${global} must not rebind to a caller parameter`, async () => {
    await assert.rejects(
      expand(quote, "boolean", `export function use(${parameter}) { return make(); }`),
      new RegExp(`app\\.ts:2:\\d+:.*${global}.*shadow`, "i"),
    );
    const { js } = await expand(quote, "boolean", "export default make();");
    const m = await import(`data:text/javascript,${encodeURIComponent(js["app.js"])}`);
    assert.equal(m.default, true);
  });
}

test("type-only shadows do not capture generated value reads", async () => {
  const { js } = await expand(
    "Math.max(40, 42)",
    "number",
    "type Math = string; export default make();",
  );
  const m = await import(`data:text/javascript,${encodeURIComponent(js["app.js"])}`);
  assert.equal(m.default, 42);
});

test("value-only shadows do not capture generated type references", async () => {
  await expand("null as Date | null", "Date | null", "const Date = 42; export default make();");
});
