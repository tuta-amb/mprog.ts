import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import { firstProject, requireSourceFile } from "../../src/native-project.ts";
import { createProjectFileSystem } from "../../src/project-filesystem.ts";
import { buildFixture } from "../support/build-fixture.ts";

const operations = (retain: boolean) => `
  import type {Quote} from "mprog.ts/meta";
  export function keep<T>(v:Quote<T>):Quote<T>{console.log("keep"); return v;}
  export function drop<T>(v:Quote<T>):Quote<number>{console.log("drop"); return quote { ${retain ? "(~{v},0)" : "0"} };}
  export function other<T>(first:Quote<T>,second:Quote<T>):Quote<T>{return second;}
`;
const prefix = `
  import {keep,drop,other} from "./ops.tmacro" with {type:"macro"};
  const variants={idle:{read(n:number):number{return n+1}},active:{read(n:number):number{return n+2}}};
  let state:"idle"|"active"="idle";
`;
function selectedMethod(input: string) {
  const file = "/app.ts";
  const text = input.replace(
    /^\s*import[^;]+;/u,
    "declare function keep<T>(value:T):T; declare function drop<T>(value:T):number; declare function choose<T>(a:T,b:NoInfer<T>):T;",
  );
  using api = new API();
  using snap = api.createSnapshot({
    fileSystem: createProjectFileSystem([[file, text]]),
    createPrograms: [
      {
        rootFiles: [file],
        compilerOptions: {
          strict: true,
          module: ModuleKind.ESNext,
          target: ast.ScriptTarget.ES2022,
          types: [],
        },
      },
    ],
  });
  const { program, checker } = firstProject(snap);
  assert.deepEqual(program.getSemanticDiagnostics(), []);
  const source = requireSourceFile(program, file);
  const token = ast.getTokenAtPosition(source, text.lastIndexOf("read(10)"));
  assert.ok(
    ast.isPropertyAccessExpression(token.parent) && ast.isCallExpression(token.parent.parent),
  );
  const signature = checker.getResolvedSignature(token.parent.parent);
  const method = signature.declaration?.resolve();
  assert.ok(method && ast.isMethodDeclaration(method));
  assert.equal(checker.typeToString(checker.getReturnTypeOfSignature(signature)), "number");
  return method.getText();
}
test("the pinned native checker selects distinct authored methods of equal structural type", () => {
  const selected = (effect: string) =>
    selectedMethod(`${prefix}${effect}; export const observed=keep(variants[state]).read(10);`);
  assert.match(selected('drop(state="active")'), /n\+2/u);
  assert.match(selected("0"), /n\+1/u);
});
const examples = [
  ["separate call", 'drop(state="active"); export const observed=keep(variants[state]).read(10);'],
  ["nested syntax", 'export const observed=keep((drop(state="active"),variants[state])).read(10);'],
  [
    "inferred binding",
    'drop(state="active"); const receiver=keep(variants[state]); export const observed=receiver.read(10);',
  ],
  [
    "immutable receiver alias",
    'drop(state="active"); const receiver=keep(variants[state]); const view=receiver; export const observed=view.read(10);',
  ],
  [
    "copied call through a transitive immutable receiver alias",
    'drop(state="active"); const receiver=keep(variants[state]); const first=(receiver); const view=(first); export const observed=keep(view.read(10));',
  ],
  [
    "unwritten mutable receiver",
    'drop(state="active"); const receiver=keep(variants[state]); let view=receiver; export const observed=view.read(10);',
  ],
  [
    "stored receiver reached through an ordinary object",
    'drop(state="active"); const receiver=keep(variants[state]); const view={model:receiver}; export const observed=view.model.read(10);',
  ],
  [
    "nested identity seals",
    'drop(state="active"); export const observed=keep(keep(variants[state])).read(10);',
  ],
  [
    "nested identity seals through a stored value",
    'drop(state="active"); const receiver=keep(variants[state]); export const observed=keep(receiver).read(10);',
  ],
  [
    "later copied consumer",
    'drop(state="active"); const receiver=keep(variants[state]); export const observed=keep(receiver.read(10));',
  ],
] as const;
for (const [name, body] of examples) {
  test(`a structural result seal cannot hide a changed authored method: ${name}`, (t) => {
    const bad = buildFixture(t, {
      "ops.tmacro": operations(false),
      "main.ts": `${prefix}${body}console.log(observed);`,
    }).build();
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(
      bad.stderr,
      /main\.ts:\d+:\d+:.*(?:native overload|selected.*member|selected.*method|instantiation)/iu,
    );
  });
  test(`retaining the selected authored method allows a structural result seal: ${name}`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": operations(true),
      "main.ts": `${prefix}${body}console.log(observed);`,
    });
    const built = app.build();
    assert.equal(built.status, 0, built.stderr);
    const run = app.app();
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "12");
  });
}
test("dropping unrelated syntax does not inhibit a stable selection or a deliberately different same-shaped capture", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": operations(false),
    "main.ts":
      prefix +
      `
    drop(state="active");
    export const stable=keep(variants.active).read(10);
    export const intended=other(variants.active,variants.idle).read(10);
    console.log(stable,intended);
  `,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const run = app.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "12 11");
});

test("a later discarded consumer imposes no method-selection obligation", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": operations(false),
    "main.ts":
      prefix +
      `
      drop(state="active");
      const receiver=keep(variants[state]);
      drop(receiver.read(10));
      drop(keep(variants[state]).read(10));
      console.log("safe");
    `,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.stdout.split(/\r?\n/u).filter((line) => line === "keep").length, 1);
  assert.equal(app.app().stdout.trim(), "safe");
});
test("an immutable receiver alias imposes no selection on discarded, shadowed or deliberately different values", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": operations(false),
    "main.ts":
      prefix +
      `
      drop(state="active");
      const receiver=keep(variants[state]); const view=receiver;
      drop(view.read(10));
      {
        const receiver=other(variants.active,variants.idle); const view=receiver;
        console.log(view.read(10));
      }
      let changed=receiver; changed=variants.active;
      const restored=changed; console.log(restored.read(10));
    `,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim().split(/\r?\n/u).join(" "), "11 12");
});
test("a paired native selection follows a definite restoration on either branch without assuming a mutable never changed", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": operations(false),
    "main.ts":
      prefix +
      `
      drop(state="active"); const original=keep(variants[state]);
      let now=original; if (Math.random()<0.5) {now=variants.active;} else {now=variants.active;}
      const restored=now; console.log(restored.read(10));
      let dormant=original; drop(dormant.read(10));
    `,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "12");
  assert.doesNotMatch(
    readFileSync(join(app.root, "dist/main.js"), "utf8"),
    /__mprog_selection_origin/u,
  );
});
test("a possible mutable restoration cannot be certified by the first structurally identical native declaration", (t) => {
  const activeFirst = prefix.replace(
    "idle:{read(n:number):number{return n+1}},active:{read(n:number):number{return n+2}}",
    "active:{read(n:number):number{return n+2}},idle:{read(n:number):number{return n+1}}",
  );
  const app = buildFixture(t, {
    "ops.tmacro": operations(false),
    "main.ts": `${activeFirst}
      drop(state="active");const receiver=keep(variants[state]);
      let maybe=receiver;if([].length>0){maybe=variants.active;}
      const view=maybe; console.log(view.read(10));`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stderr + built.stdout);
  assert.match(built.stderr, /main\.ts:\d+:\d+:.*selected native method/iu);
});
test("a restoration witness that would change another native instantiation is not proof", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": operations(false),
    "main.ts": `${prefix}
      function keys<T extends object>(_value:T): (keyof T)[] {return [];}
      keys(variants.active);
      drop(state="active"); const initial=keep(variants[state]);
      let view=initial;view=variants.active; console.log(view.read(10));`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout + built.stderr);
  assert.match(built.stderr, /cannot certify.*selected native method/iu);
});
for (const retain of [false, true]) {
  test(`an authored directive ${retain ? "does not disturb valid" : "cannot authorize missing"} native restoration evidence`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": operations(retain),
      "main.ts": `${prefix}
      drop(state="active"); const bin=[variants.active]; const first=keep(variants[state]);
      // @ts-ignore Ordinary assignment is legal, but a compiler proof must not use this directive.
      bin[0]=first;
      let selected=first; selected=bin[0]; console.log(selected.read(10));`,
    });
    const built = app.build();
    assert.equal(built.status, retain ? 0 : 1, built.stdout + built.stderr);
    if (retain) {
      assert.equal(app.app().stdout.trim(), "12");
    } else {
      assert.match(built.stderr, /main\.ts:\d+:\d+:.*selected native method/iu);
    }
  });
}
test("an unrelated suppressed assignment does not invalidate a definite native restoration", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": operations(false),
    "main.ts": `${prefix}
      // @ts-expect-error unrelated to the receiver or its restoration
      const noise:number="noise";
      drop(state="active"); const first=keep(variants[state]);
      let selected=first; selected=variants.active; console.log(selected.read(10));`,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stdout + built.stderr);
  assert.equal(app.app().stdout.trim(), "12");
});
test("restoration inside surviving syntax is checked only after the child settles", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": operations(false),
    "main.ts":
      prefix +
      `
      const observed=keep((drop(state="active"),state="active",variants[state])).read(10);
      console.log(observed);
    `,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "12");
});

for (const [kind, body] of [
  [
    "arrow field",
    prefix.replace(
      "idle:{read(n:number):number{return n+1}},active:{read(n:number):number{return n+2}}",
      "idle:{read:(n:number)=>n+1},active:{read:(n:number)=>n+2}",
    ),
  ],
  ["function field", prefix.replaceAll("read(n:number):number", "read:function(n:number):number")],
] as const) {
  for (const retain of [false, true]) {
    test(`an own ${kind} ${retain ? "keeps" : "cannot silently switch"} its selected native declaration`, (t) => {
      const app = buildFixture(t, {
        "ops.tmacro": operations(retain),
        "main.ts": `${body}drop(state="active"); export const observed=keep(variants[state]).read(10); console.log(observed);`,
      });
      const built = app.build();
      assert.equal(built.status, retain ? 0 : 1, built.stderr + built.stdout);
      if (retain) {
        assert.equal(app.app().stdout.trim(), "12");
      } else {
        assert.match(built.stderr, /selected native method or callable member/u);
      }
    });
  }
}

for (const retain of [false, true]) {
  test(`an ordinary importing module ${retain ? "retains" : "cannot change"} a method selected through an exported structural result`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": operations(retain),
      "model.ts": `${prefix}drop(state="active"); export const receiver=keep(variants[state]);`,
      "main.ts": 'import {receiver} from "./model.js"; console.log(receiver.read(10));',
    });
    const built = app.build();
    assert.equal(built.status, retain ? 0 : 1, built.stderr + built.stdout);
    if (retain) {
      assert.equal(app.app().stdout.trim(), "12");
    } else {
      assert.match(built.stderr, /main\.ts:\d+:\d+:.*selected native method/iu);
    }
  });
}

const nestedOps = (retain: boolean) =>
  operations(retain) +
  `export function choose<T>(first:Quote<T>,second:Quote<NoInfer<T>>):Quote<T>{return second;}`;
const nestedVariants = `
  import {keep,drop,choose} from "./ops.tmacro" with {type:"macro"};
  const cold={read(n:number){return n+1}}, hot={read(n:number){return n+2}};
  interface Ring {next: Ring}
  const ring:Ring={get next(){return this;}};
  const variants={idle:{handlers:{current:cold},reserve:hot,ring},active:{handlers:{current:hot},reserve:cold,ring}};
  let state:"idle"|"active"="idle";
`;
for (const retain of [false, true]) {
  test(`copying a nested table of handlers ${retain ? "preserves" : "cannot silently switch"} the selected method`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": nestedOps(retain),
      "main.ts":
        nestedVariants +
        `
        drop(state="active"); const receiver=keep(variants[state]);
        const table=receiver.handlers; export const value=table.current.read(10);console.log(value);
      `,
    });
    const built = app.build();
    assert.equal(built.status, retain ? 0 : 1, built.stdout + built.stderr);
    if (retain) {
      assert.equal(app.app().stdout.trim(), "12");
    } else {
      assert.match(built.stderr, /main\.ts:\d+:\d+:.*selected native method/u);
    }
  });
}

test("a deliberately different captured handler is not responsible for its sibling's declaration", (t) => {
  const app = buildFixture(t, {
    "ops.tmacro": nestedOps(false),
    "main.ts":
      nestedVariants +
      `
      const chosen=choose(variants["active"],variants["idle"]);
      console.log(chosen.handlers.current.read(10));
      drop(state="active"); const receiver=keep(variants[state]);drop(receiver.handlers.current.read(10));
    `,
  });
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(app.app().stdout.trim(), "11");
});

test("native nested selections distinguish a receiver's actual path from the same declaration on a sibling", () => {
  const read = ";const selected=keep(variants[state]);selected.handlers.current.read(10);";
  assert.match(selectedMethod(nestedVariants + 'drop(state="active")' + read), /n\+2/u);
  assert.match(selectedMethod(nestedVariants + "0" + read), /n\+1/u);
  assert.match(
    selectedMethod(
      nestedVariants + 'choose(variants["active"],variants["idle"]).handlers.current.read(10);',
    ),
    /n\+2/u,
  );
  assert.match(
    selectedMethod(nestedVariants + "variants.idle.handlers.current.read(10);"),
    /n\+1/u,
  );
  assert.match(selectedMethod(nestedVariants + "variants.idle.reserve.read(10);"), /n\+2/u);
});
for (const certain of [false, true]) {
  test(`a nested handler after a ${certain ? "definite" : "possible"} mutable restoration`, (t) => {
    const app = buildFixture(t, {
      "ops.tmacro": nestedOps(false),
      "main.ts":
        nestedVariants +
        `
      drop(state="active");const first=keep(variants[state]);let current=first;
      ${certain ? "current=variants.active;" : "if([].length){current=variants.active;}"}
      const table=current.handlers;console.log(table.current.read(10));`,
    });
    const built = app.build();
    assert.equal(built.status, certain ? 0 : 1, built.stderr + built.stdout);
    if (certain) {
      assert.equal(app.app().stdout.trim(), "12");
    } else {
      assert.match(built.stderr, /selected native method/u);
    }
  });
}
