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
    "ops.tmacro": `${meta}\n${module}`,
    "main.ts": `import {outer} from "./ops.tmacro" with {type:"macro"};\n${caller}`,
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
      `${higherOrder}export function outer<T>(): Quote<string> { ${action} }`,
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

test("a callback held by the child reads the still-live outer recursion frame", (t) => {
  const app = project(
    t,
    `let read: () => string;
    export function outer<T>(depth: number): Quote<string> {
      if (depth) {
        read = () => getTypeArg<T>().kind;
        return outer<number>(depth - 1);
      }
      return quote { ~{getTypeArg<T>().kind + ":" + read()} };
    }`,
    "console.log(outer<boolean>(1));",
  );
  assert.equal(output(app), "number:boolean");
});

test("a retained callback cannot revive its closed creator in a same-declaration call", (t) => {
  const app = project(
    t,
    `let original: () => string;
    export function outer<T>(first: boolean): Quote<string> {
      if (first) {
        original = () => getTypeArg<T>().kind;
        return quote { "first" };
      }
      return quote { ~{original()} };
    }`,
    "console.log(outer<number>(true),outer<string>(false));",
  );
  const built = app.build();
  assert.equal(built.status, 1);
  assert.match(built.stderr, /expired macro invocation/iu);
});

test("plain JS evaluation order, defaults, rest, arguments and local shadows stay native", (t) => {
  const app = project(
    t,
    `const trace: string[]=[];
    function mark(x:number) { trace.push(String(x)); return x; }
    export function child<T>(x:number=mark(17),...r:number[]): Quote<string> {
      const data=[x,...r,arguments.length,getTypeArg<T>().kind].join("/");
      return quote { ~{data} };
    }
    export function outer<T>(): Quote<string> {
      const a=child<T>(mark(3),mark(5)), b=child<string>();
      function shadow() {
        const child=(x:number)=>mark(x+1); return child(6);
      }
      const n=shadow();
      return quote { [~{a},~{b},~{n},~{trace.join(",")}].join(";") };
    }`,
    "console.log(outer<boolean>());",
  );
  assert.equal(output(app), "3/5/2/boolean;17/0/string;7;3,5,17,7");
});

test("unframed calls cannot enter even default parameter initializers", (t) => {
  const app = project(
    t,
    `function use(f:()=>Quote<number>) {return f();}
    export function inner<T>(x:number=(console.log("unexpected-default-effect"),1)): Quote<number> {
      return quote { ~{x} };
    }
    export function outer(): Quote<number> { return use(inner); }`,
    "console.log(outer());",
  );
  const built = app.build();
  assert.equal(built.status, 1);
  assert.match(built.stderr, /ops\.tmacro:\d+:\d+: Generic macro 'inner'/u);
  assert.doesNotMatch(built.stdout, /unexpected-default-effect/u);
});

test("a closed host alias is inspectable; a composite free slot is not a closed type", (t) => {
  const header = `type Box<T>={value:T};
    export function nested<T>():Quote<string> {return quote {~{getTypeArg<T>().fields[0].type.kind}};}
    `;
  const good = project(
    t,
    `${header}export function outer():Quote<string>{return nested<Box<number>>();}`,
    "console.log(outer());",
  );
  assert.equal(output(good), "number");
  const bad = project(
    t,
    `${header}export function outer<T>():Quote<string>{return nested<Box<T>>();}`,
    "console.log(outer<number>());",
  );
  const built = bad.build();
  assert.equal(built.status, 1);
  assert.match(built.stderr, /MP_INTRINSIC.*unsupported generic substitution/u);
});

test("a forged syntax argument is rejected before the child body even if discarded", (t) => {
  const app = project(
    t,
    `export function inner(_x:Quote<number>):Quote<number>{
      console.log("unexpected-child-effect"); return quote{9};
    }
    export function outer():Quote<number>{return inner(0 as unknown as Quote<number>);}`,
    "console.log(outer());",
  );
  const built = app.build();
  assert.equal(built.status, 1);
  assert.match(built.stderr, /authentic expression quote|authenticated (?:expression|syntax)/iu);
  assert.doesNotMatch(built.stdout, /unexpected-child-effect/u);
});

test("a child cannot return a statement where a genuine expression result is required", (t) => {
  const app = project(
    t,
    `export function inner():Quote<number>{
      return quote statements { const x=1; } as unknown as Quote<number>;
    }
    export function outer():Quote<number>{inner();return quote{9};}`,
    "console.log(outer());",
  );
  const built = app.build();
  assert.equal(built.status, 1);
  assert.match(built.stderr, /authentic expression quote/iu);
});

test("an ordinary generic class cannot lend its erased type parameter to a builder", (t) => {
  const field = `export function field<A>():Quote<string>{
    console.log("visited-child");return quote{~{getTypeArg<A>().fields[0].type.kind}};
  }`;
  const good = project(
    t,
    `${field}class Reader<X>{read(){return field<{item:number}>()}}
    export function outer():Quote<string>{return new Reader<string>().read()}`,
    "console.log(outer());",
  );
  assert.equal(output(good, "visited-child"), "number");
  const bad = project(
    t,
    `${field}class Reader<X>{read(){return field<{item:X}>()}}
    export function outer():Quote<string>{const a=new Reader<number>().read(),b=new Reader<string>().read();return quote{~{a}+":"+~{b}}}`,
    "console.log(outer());",
  );
  const r = bad.build();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ops\.tmacro:\d+:\d+: MP_INTRINSIC.*generic substitution/u);
  assert.doesNotMatch(r.stdout, /visited-child/u);
});
