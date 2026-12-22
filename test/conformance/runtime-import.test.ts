import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const macro =
  "import type { Quote } from 'mprog.ts/meta'; export function one(): Quote<number> { return quote { 1 }; }";
for (const arg of [
  "`./m.tmacro`",
  '("./m.tmacro")',
  '((<string>"./m.tmacro")! as string) satisfies string',
]) {
  test(`a statically spelled runtime import of ${arg} cannot leak a compile-only module`, (t) => {
    const result = buildFixture(t, {
      "main.ts": `export const load = () => import(${arg});`,
      "m.tmacro": macro,
    }).build();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /main\.ts:1:\d+: Cannot dynamically import a compile-time module/u);
  });
}

test("the native compiler still rewrites an ordinary helper and leaves dynamic selectors alone", (t) => {
  const app = buildFixture(t, {
    "main.ts":
      'export const dynamic = (name: string) => import(name); console.log((await import(`./helper.ts`)).value, (await dynamic("./helper.js")).value);',
    "helper.ts": "export const value=42;",
    "m.tmacro": macro,
  });
  const result = app.build();
  assert.equal(result.status, 0, result.stderr);
  const runtime = app.app();
  assert.equal(runtime.status, 0, runtime.stderr);
  assert.equal(runtime.stdout.trim(), "42 42");
});
