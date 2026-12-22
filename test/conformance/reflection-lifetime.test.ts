import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../../src/compiler.ts";
import { createReflectionFrame } from "../../src/reflection-frame.ts";

const meta = 'import {getTypeArg, type Quote, type Type} from "mprog.ts/meta";';
async function buildsWith(implementation: string) {
  return await compileProject({
    entry: "app.ts",
    files: {
      "app.ts": `
        import { store, read } from "./lifetime.tmacro" with {type: "macro"};
        export const saved = store<{x: number}>();
        export const recovered = read();`,
      "lifetime.tmacro": meta + implementation,
    },
  });
}
test("a module may keep plain data copied from an active reflection frame", async () => {
  const result = await buildsWith(`
    let name = "";
    export function store<T>(): Quote<number> {
      const t = getTypeArg<T>();
      if (!t.finiteRecord) throw new TypeError("expected named fields");
      name = t.fields[0].name; return quote { 0 };
    }
    export function read(): Quote<string> { return quote { ~{name} }; }`);
  assert.match(result.js["app.js"], /"x"/);
});

for (const field of ["name", "finiteRecord", "fields", "members"]) {
  test(`a retained type cannot read ${field} from an expired invocation`, async () => {
    await assert.rejects(
      buildsWith(`
        let saved: Type<unknown>;
        export function store<T>(): Quote<number> {
          saved = getTypeArg<T>(); return quote { 0 };
        }
        export function read(): Quote<number> { void saved.${field}; return quote { 1 }; }`),
      /expired.*(?:invocation|frame)|(?:invocation|frame).*expired/i,
    );
  });
}

test("a quote cannot smuggle an expired type witness through module state", async () => {
  await assert.rejects(
    buildsWith(`
      let saved: Quote<number>;
      export function store<T>(): Quote<number> {
        const t = getTypeArg<T>();
        saved = quote { ((_x: ~{t} | null) => 1)(null) };
        return quote { 0 };
      }
      export function read(): Quote<number> { return saved; }`),
    /expired.*(?:invocation|frame)|(?:invocation|frame).*expired/i,
  );
});

test("promoting a live requirement copies its evidence, without reviving a child's aliases", () => {
  const caller = createReflectionFrame();
  const child = createReflectionFrame();
  const raw = {
    get name() {
      throw new Error("promoting must not read a display name");
    },
    get syntax() {
      throw new Error("promoting must not read a display spelling");
    },
    kind: "number",
  };
  const original = child.type<number>("number", raw);
  const promoted = caller.adopt(original);
  assert.notEqual(original, promoted);
  assert.equal(caller.adopt(original), promoted);
  child.close();
  assert.throws(() => original.kind, /expired/iu);
  assert.throws(() => caller.adopt(original), /expired/iu);
  assert.equal(promoted.kind, "number");
  assert.throws(() => caller.adopt({} as typeof original), /live reflected type token/iu);
  caller.close();
  assert.throws(() => promoted.kind, /expired/iu);
});
