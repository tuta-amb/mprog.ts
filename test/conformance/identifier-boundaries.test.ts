import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

test("minted identifiers stay whole native tokens on both sides of keyword and member boundaries", (t) => {
  const app = buildFixture(t, {
    "main.ts": `import {probe} from "./m.tmacro" with {type:"macro"};
      const typeoftmp$macro1="captured"; const tmp="key";
      const native=[typeof tmp,tmp in {key:1},tmp.toUpperCase(),tmp?.length,void tmp];
      console.log(JSON.stringify([native,probe()]));`,
    "m.tmacro": `import {freshIdentifier,type Quote} from "mprog.ts/meta";
      export function probe():Quote<unknown>{const id=freshIdentifier("tmp");
        return quote {(()=>{const~{id}="key";
          return [typeof~{id},~{id}in {key:1},~{id}.toUpperCase(),~{id}?.length,void~{id}];
        })()};}`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  const [native, expanded] = JSON.parse(ran.stdout);
  assert.deepEqual(native, ["string", true, "KEY", 3, null]);
  assert.deepEqual(expanded, native);
});
