import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const moduleSource = `import type { Quote } from "mprog.ts/meta";
export function constant(n: number): Quote<number> { return quote { ~{n} }; }`;
const header = 'import { constant } from "./m.tmacro" with { type: "macro" };';

test("computed object method and accessor names run in the object literal's immediate region", (t) => {
  const example = buildFixture(t, {
    "m.tmacro": moduleSource,
    "main.ts": `${header}
      const key = 3;
      const methods = { [constant(key)]() { return "method" } };
      const fields = { get [constant(key + 1)]() { return "get" } };
      console.log(Object.keys(methods)[0], Object.keys(fields)[0]);`,
  });
  const built = example.build();
  assert.equal(built.status, 0, built.stderr);
  const result = example.app();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "3 4");
});

test("a method body across the same boundary is still deferred", (t) => {
  const example = buildFixture(t, {
    "m.tmacro": moduleSource,
    "main.ts": `${header}
      const key = 3;
      const entry = { method() { return constant(key) } };
      entry.method();`,
  });
  const built = example.build();
  assert.equal(built.status, 1, built.stderr);
  assert.match(built.stderr, /constant|dominat/iu);
});
