import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import {getTypeArg, type Quote, type Type} from "mprog.ts/meta";';
function project(
  t: TestContext,
  module: string,
  caller: string,
  other: Record<string, string> = {},
) {
  return buildFixture(t, {
    ...other,
    "ops.tmacro": meta + "\n" + module,
    "main.ts": 'import {outer} from "./ops.tmacro" with {type:"macro"};\n' + caller,
  });
}
function output(app: ReturnType<typeof project>, marker?: string) {
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  if (marker) {
    assert.equal(
      (built.stdout + built.stderr).split(marker).length - 1,
      1,
      "expected one builder effect",
    );
  }
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

const pair = `export function pair<A,B>(): Quote<string> {
  const a=getTypeArg<A>().kind, b=getTypeArg<B>().kind;
  return quote { ~{a + ":" + b} };
}`;
for (const separate of [false, true]) {
  test(`swapped witnesses follow the declaration in a ${separate ? "cross-module" : "local"} builder call`, (t) => {
    const call = separate ? "forward" : "pair";
    const source = separate
      ? 'import {pair as forward} from "./pair.tmacro" with {type:"macro"};'
      : pair;
    const app = project(
      t,
      source +
        `
      export function outer<A,B>(): Quote<string> { return ${call}<B,A>(); }`,
      "console.log(outer<number,string>(), outer<string,number>());",
      separate ? { "pair.tmacro": meta + pair } : {},
    );
    assert.equal(output(app), "string:number number:string");
  });
}

const leases = `
  let savedType: Type, savedQuote: Quote<string>;
  export function child<T>(): Quote<string> {
    const w=getTypeArg<T>(); savedType=w;
    savedQuote=quote { ((_unused: ~{w} | null) => "child")(null) };
    return savedQuote;
  }
  export function read(): Quote<string> { return quote { ~{savedType.kind} }; }
  export function steal(): Quote<string> { return savedQuote; }
`;
test("a parent can use the promoted child result and still read its own witness", (t) => {
  const app = project(
    t,
    leases +
      `
    export function outer<T>(): Quote<string> {
      const parent=getTypeArg<T>(), result=child<T>();
      return quote { ~{result} + ":" + ~{parent.kind} };
    }`,
    "console.log(outer<number>());",
  );
  assert.equal(output(app), "child:number");
});
for (const [sibling, label] of [
  ["read", "raw type"],
  ["steal", "unpromoted quote"],
] as const) {
  test(`a sibling cannot use the saved ${label} while the outer frame is live`, (t) => {
    const app = project(
      t,
      leases +
        `
      export function outer<T>(): Quote<string> {
        const returned = child<T>(), parent = getTypeArg<T>();
        const kept = quote { ~{returned} + ":" + ~{parent.kind} };
        const fromSibling = ${sibling}(); return quote { ~{kept} + ~{fromSibling} };
      }`,
      "console.log(outer<number>());",
    );
    const built = app.build();
    assert.equal(built.status, 1);
    assert.match(built.stderr, /expired|stale|no longer (?:live|active)|out(?:side| of).*scope/iu);
  });
}

const higherOrder = `function use(f: () => Quote<string>) { return f(); }
  export function inner<T>(): Quote<string> {
    console.log(["inner", "body", "ran"].join("-")); return quote { ~{getTypeArg<T>().kind} };
  }`;
for (const [label, action, expected] of [
  ["direct callback", "return use(() => inner<string>());", "string"],
  ["native specialization alias", "const f=inner<number>; return f();", "number"],
] as const) {
  test(`a ${label} uses its own instantiation, not the enclosing boolean`, (t) => {
    const app = project(
      t,
      higherOrder + `export function outer<T>(): Quote<string> { ${action} }`,
      "console.log(outer<boolean>());",
    );
    assert.equal(output(app, "inner-body-ran"), expected);
  });
}

test("erasing the callback signature cannot substitute the enclosing type or run an unframed body", (t) => {
  const app = project(
    t,
    higherOrder +
      `
    export function outer<T>(): Quote<string> {
      const g: () => Quote<string> = inner<string>; return use(g);
    }`,
    "console.log(outer<boolean>());",
  );
  const built = app.build();
  if (built.status === 0) {
    // A compiler that carries a certified specialization with the value need
    // not reject this case; it still must observe string, never outer boolean.
    const run = app.app();
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "string");
    return;
  }
  assert.equal(built.status, 1);
  assert.match(
    built.stderr,
    /frame|speciali[sz]ation|type (?:argument|witness)|direct (?:macro )?call/iu,
  );
  assert.doesNotMatch(built.stdout + built.stderr, /inner-body-ran/u);
});

test("a bare erased generic callback without type evidence fails before the builder body", (t) => {
  const app = project(
    t,
    higherOrder +
      `
    export function outer<T>(): Quote<string> { return use(inner); }`,
    "console.log(outer<boolean>());",
  );
  const built = app.build();
  assert.equal(built.status, 1);
  assert.match(
    built.stderr,
    /frame|speciali[sz]ation|type (?:argument|witness)|direct (?:macro )?call/iu,
  );
  assert.doesNotMatch(built.stdout + built.stderr, /inner-body-ran/u);
});
