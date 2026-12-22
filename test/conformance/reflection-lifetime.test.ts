import assert from "node:assert/strict";
import { test } from "node:test";
import { compileProject } from "../../src/compiler.ts";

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
