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

function rootFailure(run: () => unknown) {
  try {
    run();
  } catch (error) {
    let root: unknown = error;
    while (root instanceof Error && root.cause !== undefined) {
      root = root.cause;
    }
    assert.ok(root instanceof Error);
    assert.equal(root.message, "registry setup failed");
    return root;
  }
  assert.fail("expected the module initializer to throw");
}

test("failed initialization runs once per build, even when its first failure was caught", async (t) => {
  const log = t.mock.method(console, "info", () => {});
  const source =
    meta +
    `
    console.info("registry setup");
    throw new Error("registry setup failed");
    export function read(): Quote<number> { return quote { 1 }; }`;
  const reasons = [];
  for (let build = 0; build < 2; build++) {
    const module = await prepareMacroModule("registry.tmacro", source);
    const first = rootFailure(() => module.invoke("read", [], {}));
    const again = rootFailure(() => module.invoke("read", [], {}));
    reasons.push([first, again]);
  }
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["registry setup"], ["registry setup"]],
  );
  for (const [first, again] of reasons) {
    assert.equal(again, first);
  }
  assert.notEqual(reasons[0][0], reasons[1][0]);
});

test("a caught callable failure does not poison or reinitialize a ready module", async (t) => {
  const log = t.mock.method(console, "info", () => {});
  const module = await prepareMacroModule(
    "ready.tmacro",
    meta +
      `
    console.info("ready setup"); let attempts = 0;
    export function read(): Quote<number> {
      if (++attempts === 1) throw new Error("try the builder again");
      return quote { ~{attempts} };
    }`,
  );
  assert.throws(() => module.invoke("read", [], {}), /try the builder again/u);
  assert.equal(readValue(module.invoke("read", [], {})), 2);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments),
    [["ready setup"]],
  );
});

test("diagnostic formatting cannot replace an escaping non-coercible child reason", async () => {
  using module = await prepareMacroModule(
    "reason.tmacro",
    `${meta}
export function fail(): Quote<number> { throw Object.create(null); }
export function outer(): Quote<number> { return fail(); }`,
  );
  assert.throws(
    () => module.invoke("outer", [], {}),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /Unprintable thrown value \(last observed failing builder call: reason\.tmacro:3:\d+\)/u,
      );
      assert.ok(error.cause && Object.getPrototypeOf(error.cause) === null);
      return true;
    },
  );
});
