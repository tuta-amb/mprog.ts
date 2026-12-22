import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../../src/compiler.ts";
import { buildFixture } from "../support/build-fixture.ts";

const moduleSource = `import type {Quote} from "mprog.ts/meta";
  let n = 0;
  export function next(): Quote<number> {return quote { ~{++n} };}`;
const use = 'import {next} from "./seq.tmacro" with {type:"macro"};';
const files = {
  "ä.ts": use + "export const second = next();",
  "z.ts": use + "export const first = next();",
  "seq.tmacro": moduleSource,
  "main.ts":
    'import {first} from "./z.ts"; import {second} from "./ä.ts"; console.log(first,second);',
};
test("stateful expansion order is independent of CLI collation", (t) => {
  const fixture = buildFixture(t, files);
  for (const locale of ["en_US.UTF-8", "sv_SE.UTF-8"]) {
    const result = fixture.build({
      ...process.env,
      LANG: locale,
      LANGUAGE: locale,
      LC_ALL: locale,
    });
    assert.equal(result.status, 0, result.stderr);
    const app = fixture.app();
    assert.equal(app.status, 0, app.stderr);
    assert.equal(app.stdout.trim(), "1 2");
  }
});

test("the public compiler normalizes project keys before scheduling independent calls", async () => {
  const a = await compileProject({ entry: "main.ts", files });
  const b = await compileProject({
    entry: "main.ts",
    files: Object.fromEntries(Object.entries(files).reverse()),
  });
  assert.deepEqual(a.js, b.js);
  assert.deepEqual(a.expanded, b.expanded);
});
