import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const child = `import type {Quote} from "mprog.ts/meta";
console.log("builder initialized");
export function child(): Quote<number> {return quote {7};}`;
const header = 'import {child as selected} from "./child.tmacro" with {type:"macro"};\n';

for (const member of ["$mprog$host", "$mprog$host$at", "$mprog$caller", "$mprog$caller$at"]) {
  test(`authored ${member} cannot escape from a marked import despite native suppression`, (t) => {
    const app = buildFixture(t, {
      "main.ts":
        header + `// @ts-ignore\nexport type Leaked=selected.${member};\nconsole.log(selected());`,
      "child.tmacro": child,
    });
    const result = app.build();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /private.*(editor|mapper)|editor.*(companion|signature)/iu);
    assert.doesNotMatch(result.stdout, /builder initialized/u);
  });
}

test("ordinary shadowed namespace and value properties stay ordinary", (t) => {
  const app = buildFixture(t, {
    "main.ts":
      header +
      `
namespace ordinary {
  export namespace selected { export type $mprog$host=number; }
  export const x:selected.$mprog$host=3;
}
function use(selected:{ $mprog$host:number }) {
  const value:typeof selected.$mprog$host=selected.$mprog$host;
  return value;
}
// @ts-expect-error Independent ordinary negative check.
type Bad=ordinary.selected.$mprog$caller;
console.log(selected()+ordinary.x+use({$mprog$host:5}));`,
    "child.tmacro": child,
  });
  const result = app.build();
  assert.equal(result.status, 0, result.stderr);
  const runtime = app.app();
  assert.equal(runtime.status, 0, runtime.stderr);
  assert.equal(runtime.stdout.trim(), "15");
});
