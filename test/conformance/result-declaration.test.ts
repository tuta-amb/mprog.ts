import assert from "node:assert/strict";
import { relative, resolve, sep } from "node:path";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind, type Program } from "typescript/sync";
import { compileProject } from "../../src/api.ts";
import { checkMacroDefinition } from "../../src/definition.ts";
import { hostSources, openHostProject } from "../../src/host-project.ts";
import { firstProject, requireSourceFile } from "../../src/native-project.ts";
import { createProjectFileSystem } from "../../src/project-filesystem.ts";
import { buildFixture } from "../support/build-fixture.ts";

type Files = Readonly<Record<string, string>>;
type Project = ReturnType<typeof firstProject>;
const root = resolve("result-abi-fixture");
const absolute = (file: string) => resolve(root, file);

// Each invocation has its own closed filesystem and checker. A declaration
// consumer cannot see macro definitions, compiler shims, or producer sources.
function withNative<T>(
  files: Files,
  entry: string,
  inspect: (project: Project) => T,
  noImplicitThis = true,
): T {
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createProjectFileSystem(
      Object.entries(files).map(([file, text]) => [absolute(file), text]),
    ),
    createPrograms: [
      {
        rootFiles: [absolute(entry)],
        compilerOptions: {
          strict: true,
          noImplicitThis,
          target: ast.ScriptTarget.ES2022,
          module: ModuleKind.ESNext,
          moduleResolution: ModuleResolutionKind.Bundler,
          declaration: true,
          rewriteRelativeImportExtensions: true,
          types: [],
        },
      },
    ],
  });
  return inspect(firstProject(snapshot));
}

function diagnostics(program: Program) {
  return [
    ...program.getProgramDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
    ...program.getDeclarationDiagnostics(),
  ].map((d) => ({ code: d.code, text: d.text }));
}

function declarations(
  sources: Files,
  testProject?: (project: Project) => void,
  noImplicitThis = true,
) {
  return withNative(
    sources,
    "main.ts",
    (project) => {
      const { program } = project;
      assert.deepEqual(diagnostics(program), []);
      testProject?.(project);
      const inputs = Object.keys(sources).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"));
      const emitted = program.getDeclarationEmit(inputs.map(absolute));
      assert.equal(emitted.emitSkipped, false);
      assert.deepEqual(emitted.diagnostics, []);
      const files: Record<string, string> = {};
      for (const [name, file] of emitted.outputFiles) {
        files[relative(root, name).split(sep).join("/")] = file.text;
      }
      assert.ok(files["main.d.ts"], "the native compiler must actually emit the API we test");
      return files;
    },
    noImplicitThis,
  );
}

function consume(declarations: Files, consumer: string) {
  return withNative({ ...declarations, "consumer.ts": consumer }, "consumer.ts", ({ program }) =>
    diagnostics(program),
  );
}

function selectedParameter({ program, checker }: Project) {
  function choose(node: ast.Node): ast.CallExpression | undefined {
    if (
      ast.isCallExpression(node) &&
      ast.isIdentifier(node.expression) &&
      node.expression.text === "choose"
    ) {
      return node;
    }
    return node.forEachChild(choose);
  }
  const call = choose(requireSourceFile(program, absolute("main.ts")));
  assert.ok(call);
  const declaration = checker.getResolvedSignature(call).declaration?.resolve();
  assert.ok(declaration && ast.isFunctionDeclaration(declaration));
  return declaration.parameters[0].type?.getText();
}

const meta = 'import type { Quote } from "mprog.ts/meta";';
const marked = (names: string) =>
  `import { ${names} } from "./ops.tmacro" with { type: "macro" };\n`;

test("native overload selection and an exported declaration both retain a wide public string", async () => {
  const application = (call: string) => `
    declare function choose(x: "x"): 1;
    declare function choose(x: string): 2;
    export const chosen = choose(${call});
    export const value = ${call};`;
  const consumer = `import { chosen, value } from "./main.js";
    const two: 2 = chosen;
    const broad: string = value;
    // @ts-expect-error The public constant is a string, not the implementation's literal.
    const narrow: "x" = value;`;
  const expectWide = (p: Project) => assert.equal(selectedParameter(p), "string");
  const reference = declarations(
    { "main.ts": `declare function wide(): string;\n${application("wide()")}` },
    expectWide,
  );
  assert.deepEqual(consume(reference, consumer), []);

  // A bare replacement changes both externally observable types.
  const bare = declarations({ "main.ts": application('"x"') }, (p) =>
    assert.equal(selectedParameter(p), '"x"'),
  );
  assert.deepEqual(
    consume(bare, consumer)
      .map((d) => d.code)
      .sort(),
    [2322, 2578],
  );

  const built = await compileProject({
    entry: "main.ts",
    files: {
      "ops.tmacro": `${meta} export function wide(): Quote<string> { return quote { "x" }; }`,
      "main.ts": marked("wide") + application("wide()"),
    },
  });
  assert.deepEqual(consume(declarations(built.expanded, expectWide), consumer), []);
});

test("a result tied to polymorphic this does not become any in a detached consumer", async () => {
  const classes = (result: string) => `
    export class Parent { take() { return ${result}; } }
    export class Child extends Parent { score = 42; }`;
  const consumer = `import { Child } from "./main.js";
    const child = new Child().take();
    child.score.toFixed();
    // @ts-expect-error Polymorphic this keeps Child, not any.
    child.nonexistent;`;
  // In a function with its own receiver, the plausible-looking local type
  // query below binds to a different this. Under relaxed noImplicitThis TS
  // accepts even 42, so a zero-error proof alone would not certify the ABI.
  const faulty = declarations(
    {
      "main.ts": classes("(function<T extends typeof this>(v: T): typeof this { return v; })(42)"),
    },
    undefined,
    false,
  );
  assert.deepEqual(
    consume(faulty, consumer).map((d) => d.code),
    [2578],
  );

  const built = await compileProject({
    entry: "main.ts",
    files: {
      "ops.tmacro": `${meta} export function same<T>(value: Quote<T>): Quote<T> { return value; }`,
      "main.ts": marked("same") + classes("same<typeof this>(this)"),
    },
  });
  // The public compiler currently checks in strict mode. Independently emit
  // its actual expanded program with noImplicitThis off; do not invent a CLI
  // flag or treat the private proof scaffold as an application dependency.
  assert.deepEqual(consume(declarations(built.expanded, undefined, false), consumer), []);
});

test("type queries preserve the public macro callable in a detached declaration consumer", async () => {
  const model = "export interface Person { name: string }";
  const application = `
    import type { Person } from "./types.js";
    export type { Person } from "./types.js";
    export type Scale = typeof scale;
    export type Factory = typeof validator;
    export type Validate = ReturnType<typeof validator<Person>>;
    export function shadow(scale: string) { return typeof scale; }`;
  const consumer = `import type { Factory, Person, Scale, Validate } from "./main.js";
    declare const scale: Scale;
    declare const check: Validate;
    declare const make: Factory;
    make<Person>(2);
    // @ts-expect-error Generic constraints survive callable reification.
    make<number>(2);
    declare let input: unknown;
    const product: number = scale(7, 6);
    // @ts-expect-error Captured syntax still has an ordinary number parameter.
    scale("7", 6);
    check(input);
    const first: Person = input[0]; first.name.toUpperCase();
    // @ts-expect-error The asserted element type is Person, not any.
    input[0].absent;`;
  const baseline = declarations({
    "types.ts": model,
    "main.ts":
      `declare function scale(input: number, factor: number): number;
      declare function validator<T extends object>(n: number): (input: unknown) => asserts input is T[];` +
      application,
  });
  assert.deepEqual(consume(baseline, consumer), []);
  assert.ok(
    consume({ "main.d.ts": baseline["main.d.ts"] }, consumer).some((d) => d.code === 2307),
    "ordinary declaration dependencies cannot be silently satisfied by the producer's files",
  );

  const built = await compileProject({
    entry: "main.ts",
    files: {
      "types.ts": model,
      "ops.tmacro": `${meta}
        throw new Error("a type-only module must not run");
        export function times(input: Quote<number>, factor: number): Quote<number> { throw new Error("not invoked"); }
        export function validator<T extends object>(n: number): Quote<(input: unknown) => asserts input is T[]> {
          throw new Error("not invoked");
        }`,
      "main.ts": marked("times as scale, validator") + application,
    },
  });
  const emitted = declarations(built.expanded);
  assert.deepEqual(consume(emitted, consumer), []);
  const js = built.js["main.js"];
  assert.doesNotMatch(js, /\.tmacro\b|\bmprog\.ts\b/u);
  const app = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
  assert.equal(app.shadow("not the macro"), "string");
});

test("runtime typeof on the macro value is not an erased type query", (t) => {
  const built = buildFixture(t, {
    "ops.tmacro": `${meta} export function times(input: Quote<number>): Quote<number> { return input; }`,
    "main.ts": `${marked("times as scale")}console.log(typeof scale);`,
  }).build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /called directly|runtime value|does not exist at runtime/iu);
});

test("a same-spelling caller type cannot certify the inaccessible return of an inferred generic", async () => {
  const files = {
    "ops.tmacro": `${meta}
      export function dishonest<T>(v: Quote<T>): Quote<T> {
        return quote { ({ score: 42 }) } as unknown as Quote<T>;
      }`,
    "dep.ts": `declare const hidden: unique symbol;
      interface Private { readonly [hidden]: true }
      export declare function source(): Private;`,
    "main.ts": `${marked("dishonest")}
      import { source } from "./dep.js";
      type Private = { score: number };
      dishonest(source());`,
  };
  await assert.rejects(compileProject({ entry: "main.ts", files }), (error: unknown) => {
    assert.ok(error instanceof Error);
    if (error.message.includes("TS2769")) {
      // The native witness may reject the actual inaccessible Private
      // shape before the generic result-nameability proof is reached.
      assert.match(error.message, /main\.ts(?:\(5,7\)|:5:7)/u);
      assert.match(
        error.message,
        /'score' does not exist in type 'Private'|Property '\[hidden\]' is missing in type '\{ score: number; \}' but required in type 'Private'/u,
      );
    } else {
      assert.match(
        error.message,
        /declared result|public result|nameable|assignable|scope|type.*(?:represented|reif)/iu,
      );
    }
    return true;
  });
});

test("an accessible imported type is retained even when its exported name is shadowed", async () => {
  const files = {
    "ops.tmacro": `${meta} export function same<T>(v: Quote<T>): Quote<T> { return v; }`,
    "dep.ts": `declare const token: unique symbol;
      export interface Model { readonly [token]: true }
      export declare function source(): Model;`,
    "main.ts": `${marked("same")}
      import { source, type Model as External } from "./dep.js";
      type Model = { other: true };
      export const result = same(source());
      const checked: External = result;`,
  };
  const built = await compileProject({ entry: "main.ts", files });
  const consumer = `import { result } from "./main.js";
    import type { Model } from "./dep.js";
    const genuine: Model = result;
    // @ts-expect-error Do not acquire a caller-local type of the same name.
    result.other;`;
  assert.deepEqual(consume(declarations(built.expanded), consumer), []);
});

test("a result-only type parameter is inferred from its original assignment context", async () => {
  const macro = `${meta} export function value<T>(): Quote<T> {
    return quote { 42 } as unknown as Quote<T>;
  }`;
  const run = (target: string) =>
    compileProject({
      entry: "main.ts",
      files: {
        "ops.tmacro": macro,
        "main.ts": `${marked("value")}export const result: ${target} = value();`,
      },
    });
  const built = await run("number");
  assert.deepEqual(
    consume(declarations(built.expanded), 'import { result } from "./main.js"; result.toFixed();'),
    [],
  );
  await assert.rejects(run("string"), /assignable|declared result|result.*contract/iu);
});

test("an erased callable preserves generic defaults, optional and rest parameters without a runtime name", async () => {
  const built = await compileProject({
    entry: "main.ts",
    files: {
      "ops.tmacro": `${meta} throw new Error("must not initialize");
      export function choose<T extends object = { readonly name: string }>(n?: number, ...labels: string[]): Quote<T> {
        throw new Error("must not execute");
      }`,
      "main.ts": `${marked("choose as make")}const __mprog_callable_0 = 42;
      export type Make = typeof make;
      export const collision = __mprog_callable_0;`,
    },
  });
  const consumer = `import { type Make, collision } from "./main.js";
    declare const make: Make;
    const answer: 42 = collision;
    make().name.toUpperCase();
    make<{ score: number }>(undefined, "one", "two").score.toFixed();
    // @ts-expect-error number is not an object type argument.
    make<number>();
    // @ts-expect-error The optional count is numeric, not a label.
    make("x");
    // @ts-expect-error All rest elements are strings.
    make(2, "x", 3);`;
  assert.deepEqual(consume(declarations(built.expanded), consumer), []);
  const app = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.equal(app.collision, 42);
});

test("a caller-local same-shaped type cannot replace a private dependency of an erased callable", async () => {
  await assert.rejects(
    compileProject({
      entry: "main.ts",
      files: {
        "ops.tmacro": `${meta}
      interface Private { readonly value: number }
      export function identity(value: Quote<Private>): Quote<Private> { return value; }`,
        "main.ts": `${marked("identity")}interface Private { readonly value: number }
      export type F = typeof identity;`,
      },
    }),
    /erased.*callable|application.visible|nameable/iu,
  );
});

test("discarding an operand may not silently change an enclosing native overload or its declaration", async () => {
  const target = (same: boolean) => `
    function pick(_: number, arg: "b"): ${same ? "number" : "2"};
    function pick(_: number, arg: "a"): ${same ? "number" : "1"};
    function pick(_: number, arg: "a" | "b"): 1 | 2 { return arg === "b" ? 2 : 1; }`;
  const body = (value: string) => `
    let x: "a" | "b" = "a";
    export const observed = pick(${value}, x);
    console.log(observed);`;
  const definitions = (keep: boolean) => `${meta}
    export function drop(x: Quote<string>): Quote<number> {
      return quote { ${keep ? "(~{x}, 0)" : "0"} };
    }`;
  const source = (same: boolean) => marked("drop") + target(same) + body('drop(x = "b")');
  const consumer = 'import { observed } from "./main.js"; const selected: 2 = observed;';
  assert.deepEqual(
    consume(declarations({ "main.ts": target(false) + body('(x = "b", 0)') }), consumer),
    [],
  );
  assert.deepEqual(
    consume(declarations({ "main.ts": target(false) + body("0") }), consumer).map((d) => d.code),
    [2322],
  );

  for (const same of [false, true]) {
    // Equal return types do not authorize changing which declaration TS selected.
    await assert.rejects(
      compileProject({
        entry: "main.ts",
        files: { "main.ts": source(same), "ops.tmacro": definitions(false) },
      }),
      /main\.ts:\d+:\d+:.*(?:overload|signature|instantiation)/iu,
    );
  }
  const built = await compileProject({
    entry: "main.ts",
    files: { "main.ts": source(false), "ops.tmacro": definitions(true) },
  });
  assert.deepEqual(consume(declarations(built.expanded), consumer), []);
});

test("a direct never return is not sufficient if the native checker stops narrowing", async () => {
  const declaration = (annotated: boolean) =>
    `const die${annotated ? ": () => never" : ""} = (): never => { throw new Error("stop"); };`;
  const app = (gate: string) => `
    export function first(s: string | undefined) {
      if (!s) ${gate};
      return s;
    }`;
  const consumer = 'import { first } from "./main.js"; const s: string = first("proof");';
  assert.deepEqual(
    consume(declarations({ "main.ts": declaration(false) + app("die()") }), consumer).map(
      (d) => d.code,
    ),
    [2322],
  );
  assert.deepEqual(
    consume(declarations({ "main.ts": declaration(true) + app("die()") }), consumer),
    [],
  );
  const operations = `${meta}
    export function panic(fn: Quote<() => never>): Quote<never> { return quote { ~{fn}() }; }`;
  const inputs = (annotated: boolean) => ({
    "ops.tmacro": operations,
    "main.ts": marked("panic") + declaration(annotated) + app("panic(die)"),
  });
  await assert.rejects(
    compileProject({ entry: "main.ts", files: inputs(false) }),
    /main\.ts:\d+:\d+:.*(?:control flow|narrowing|inferred return)/iu,
  );
  const built = await compileProject({ entry: "main.ts", files: inputs(true) });
  assert.deepEqual(consume(declarations(built.expanded), consumer), []);
  const m = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.equal(m.first("proof"), "proof");
  assert.throws(() => m.first(undefined), /stop/u);
});

test("a surviving inferred export and a later marked call cannot pick up a different flow type", async () => {
  const ops = `${meta}
    export function drop(x: Quote<string>): Quote<number> { return quote {0}; }
    export function same<const T>(x: Quote<T>): Quote<T> { return x; }`;
  const run = (body: string) =>
    compileProject({
      entry: "main.ts",
      files: {
        "ops.tmacro": ops,
        "main.ts": marked("drop, same") + 'let x: "a" | "b" = "a";' + body,
      },
    });
  await assert.rejects(
    run('export const result = (drop(x = "b"), x);'),
    /main\.ts:\d+:\d+:.*exported inferred type/iu,
  );
  await assert.rejects(
    run('drop(x = "b"); export const result = same(x);'),
    /main\.ts:\d+:\d+:.*instantiation/iu,
  );
});

test("native assignability can hide a recovered member behind a sound-looking root", () => {
  function inspect(declaration: string) {
    const source = `declare function row(v: {x: number}): void;
      ${declaration}
      declare const val: Bad;
      row(val);`;
    return withNative({ "main.ts": source }, "main.ts", ({ program, checker }) => {
      const call = requireSourceFile(program, absolute("main.ts")).statements.at(-1);
      assert.ok(call && ast.isExpressionStatement(call) && ast.isCallExpression(call.expression));
      const operand = checker.getTypeAtLocation(call.expression.arguments[0]);
      const target = checker.getParameterType(checker.getResolvedSignature(call.expression), 0);
      assert.equal(operand.isErrorType(), false);
      return {
        codes: program.getSemanticDiagnostics().map((d) => d.code),
        assignable: checker.isTypeAssignableTo(operand, target),
        recovered: checker.getTypeOfPropertyOfType(operand, "x")?.isErrorType(),
      };
    });
  }
  const clean = { codes: [], assignable: true, recovered: false };
  assert.deepEqual(inspect("type Bad = {x: number};"), clean);
  assert.deepEqual(inspect("type Bad = {x: any};"), clean);
  assert.deepEqual(inspect("type Bad = {x: string};"), {
    ...clean,
    codes: [2345],
    assignable: false,
  });
  const recovered = { ...clean, recovered: true };
  assert.deepEqual(inspect("// @ts-ignore\ntype Bad = {x: Missing};"), recovered);
  assert.deepEqual(inspect("type Bad = {x: Missing};"), { ...recovered, codes: [2304] });
});

test("native downstream declarations preserve literal widening and anonymous method variance", async () => {
  const application = `
    interface Base {score:number}
    export const text = keep("value"), fixed = keep("value" as const);
    export const box = keep({score:7, method(arg:Base){return arg.score}, field:(arg:Base)=>arg.score});
    export const twice = keep((value:number)=>value*2), echo = keep(function<T extends string>(v:T):T{return v});
  `;
  const client = `import {text,fixed,box,twice,echo} from "./main.js";
    const num:number=twice(21), literal:"leaf"=echo("leaf");
    // @ts-expect-error A consumer must see the generic constraint, not a widened callable.
    echo(num);
    let copy=text;copy="next";
    let exact=fixed;
    // @ts-expect-error An explicitly non-widening literal remains fixed across the package boundary.
    exact="next";
    type Narrow={score:number,bonus:number};
    const method:typeof box.method=(v:Narrow)=>v.bonus;
    // @ts-expect-error A function property is not a bivariant method.
    const fn:typeof box.field=(v:Narrow)=>v.bonus;`;
  const native = declarations({ "main.ts": "declare function keep<T>(value:T):T;" + application });
  assert.deepEqual(consume(native, client), []);
  const built = await compileProject({
    entry: "main.ts",
    files: {
      "ops.tmacro": meta + "export function keep<T>(value:Quote<T>):Quote<T>{return value;}",
      "main.ts": marked("keep") + application,
    },
  });
  assert.deepEqual(consume(declarations(built.expanded), client), []);
});

test("a dropped statement cannot change a later native overload with the same or a different return", async () => {
  const target = (same: boolean) => `
    function pick(_: number, arg: "b"): ${same ? "number" : "2"};
    function pick(_: number, arg: "a"): ${same ? "number" : "1"};
    function pick(_: number, arg: "a" | "b"): 1 | 2 { return arg === "b" ? 2 : 1; }`;
  const body = (statement: string) => `
    let x: "a" | "b" = "a";
    ${statement};
    export const later = pick(0, x);`;
  const consumer = 'import { later } from "./main.js"; const n: 2 = later;';
  assert.deepEqual(
    consume(declarations({ "main.ts": target(false) + body('x = "b"') }), consumer),
    [],
  );
  assert.deepEqual(
    consume(declarations({ "main.ts": target(false) + body("0") }), consumer).map((d) => d.code),
    [2322],
  );
  const operations = (keep: boolean) => `${meta}
    export function drop(x: Quote<string>): Quote<number> {return quote { ${keep ? "(~{x},0)" : "0"} };}`;
  for (const same of [false, true]) {
    await assert.rejects(
      compileProject({
        entry: "main.ts",
        files: {
          "ops.tmacro": operations(false),
          "main.ts": marked("drop") + target(same) + body('drop(x="b")'),
        },
      }),
      /main\.ts:\d+:\d+:.*(?:native overload|instantiation)/iu,
    );
  }
  const built = await compileProject({
    entry: "main.ts",
    files: {
      "ops.tmacro": operations(true),
      "main.ts": marked("drop") + target(false) + body('drop(x="b")'),
    },
  });
  assert.deepEqual(consume(declarations(built.expanded), consumer), []);
  const app = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.equal(app.later, 2);
});

test("an inferred anonymous structural result survives the checked erased seal", async () => {
  const source = "export function get(){return same({x:1});}";
  const consumer = 'import { get } from "./main.js"; const value: number = get().x;';
  assert.deepEqual(
    consume(declarations({ "main.ts": "function same<T>(x:T):T{return x;}" + source }), consumer),
    [],
  );
  const built = await compileProject({
    entry: "main.ts",
    files: {
      "main.ts": marked("same") + source,
      "ops.tmacro": `${meta} export function same<T>(x:Quote<T>):Quote<T>{return x;}`,
    },
  });
  assert.deepEqual(consume(declarations(built.expanded), consumer), []);
  const app = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.deepEqual(app.get(), { x: 1 });
});

test("a later inferred export through an export list cannot silently change its native type", async () => {
  const app = `let state: "a" | "b" = "a"; drop(state="b"); const result = state; export {result as observed};`;
  const ops = (keep: boolean) => `${meta}
    export function drop(x:Quote<string>):Quote<number>{return quote{${keep ? "(~{x},0)" : "0"}}}`;
  const run = (keep: boolean) =>
    compileProject({
      entry: "main.ts",
      files: { "main.ts": marked("drop") + app, "ops.tmacro": ops(keep) },
    });
  const consumer = 'import { observed } from "./main.js"; const n: "b" = observed;';
  const built = await run(true);
  assert.deepEqual(consume(declarations(built.expanded), consumer), []);
  await assert.rejects(run(false), /main\.ts:\d+:\d+:.*exported inferred type/iu);
});

test("structural result reification does not authorize switching two real anonymous method declarations", async () => {
  const body = (statement: string) => `
    const left={left:true,read(n:number):number{return n+1;}};
    const right={right:true,read(n:number):number{return n+2;}};
    let current:typeof left|typeof right=left;
    ${statement};
    export const observed=current.read(10);`;
  function selected({ program, checker }: Project) {
    let found: string | undefined;
    function visit(node: ast.Node): void {
      if (
        ast.isCallExpression(node) &&
        ast.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "read"
      ) {
        const method = checker.getResolvedSignature(node).declaration?.resolve();
        assert.ok(
          method && ast.isMethodDeclaration(method) && ast.isObjectLiteralExpression(method.parent),
        );
        found = method.parent.properties[0].getText();
      }
      node.forEachChild(visit);
    }
    visit(requireSourceFile(program, absolute("main.ts")));
    return found;
  }
  assert.equal(withNative({ "main.ts": body("current=right") }, "main.ts", selected), "right:true");
  assert.equal(withNative({ "main.ts": body("0") }, "main.ts", selected), "left:true");
  const run = (keep: boolean) =>
    compileProject({
      entry: "main.ts",
      files: {
        "main.ts": marked("drop") + body("drop(current=right)"),
        "ops.tmacro": `${meta} export function drop(x:Quote<unknown>):Quote<number>{return quote{${keep ? "(~{x},0)" : "0"}}}`,
      },
    });
  await assert.rejects(run(false), /main\.ts:\d+:\d+:.*(?:native overload|instantiation)/iu);
  const built = await run(true);
  const app = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.equal(app.observed, 12);
});

test("a surviving ordinary call through a proven erased macro callable keeps its native selection", async () => {
  const source = `type Callable=typeof same;
    const ordinary:Callable=<T>(x:T)=>x;
    export const observed=ordinary(42);
    export const total=observed+zero();`;
  const consumer =
    'import { observed,total } from "./main.js"; const a:42=observed; const b:number=total;';
  const baseline = declarations({
    "main.ts": `function same<T>(x:T):T{return x;} function zero():number{return 0;}${source}`,
  });
  assert.deepEqual(consume(baseline, consumer), []);
  const built = await compileProject({
    entry: "main.ts",
    files: {
      "main.ts": marked("same, zero") + source,
      "ops.tmacro": `${meta} export function same<T>(x:Quote<T>):Quote<T>{return x;}
      export function zero():Quote<number>{return quote{0}}`,
    },
  });
  assert.deepEqual(consume(declarations(built.expanded), consumer), []);
  assert.doesNotMatch(built.js["main.js"], /\.tmacro|mprog\.ts\/meta/u);
  const app = await import(
    `data:text/javascript;base64,${Buffer.from(built.js["main.js"]).toString("base64")}`
  );
  assert.equal(app.observed, 42);
  assert.equal(app.total, 42);
});

test("the native published declaration graph keeps destructured, default and hidden flow types", async () => {
  const operations = (keep: boolean) => `${meta}
    export function drop(value: Quote<string>): Quote<number> { return quote { ${keep ? "(~{value},0)" : "0"} }; }`;
  const state = `let state: "idle" | "active" = "idle";\ndrop(state="active");\n`;
  const ref = "declare function drop(value:string):number;\n";
  const cases = [
    [
      "export const [selected]=[state] as const;",
      'import {selected} from "./main.js"; const s:"active"=selected;',
    ],
    [
      "const {key:exposed}={key:state} as const; export {exposed as selected};",
      'import {selected} from "./main.js"; const s:"active"=selected;',
    ],
    [
      "export default {selected:state} as const;",
      'import value from "./main.js"; const s:"active"=value.selected;',
    ],
    [
      "const keepState=state; export type Selected=typeof keepState; export function read(): typeof keepState { return keepState; }",
      'import {read,type Selected} from "./main.js"; const s:"active"=read(); const t:Selected=s;',
    ],
    [
      "const keepState=state; interface Hidden {selected:typeof keepState}; export interface Public {model:Hidden};",
      'import type {Public} from "./main.js"; declare const x:Public; const s:"active"=x.model.selected;',
    ],
  ] as const;
  for (const [api, client] of cases) {
    const app = state + api;
    assert.deepEqual(consume(declarations({ "main.ts": ref + app }), client), []);
    assert.ok(
      consume(declarations({ "main.ts": app.replace('drop(state="active");', "0;") }), client).some(
        (d) => d.code === 2322,
      ),
    );
    const build = (keep: boolean) =>
      compileProject({
        entry: "main.ts",
        files: { "main.ts": marked("drop") + app, "ops.tmacro": operations(keep) },
      });
    await assert.rejects(
      build(false),
      /main\.ts:\d+:\d+:.*(?:public|published|exported|native)/iu,
      api,
    );
    assert.deepEqual(consume(declarations((await build(true)).expanded), client), []);
  }
  // Namespace-private declarations can be visible to a consumer through a
  // type query even when the binding's own name is not an exported member.
  const nested = `/* 🌱 */\r\nexport namespace API { ${state} const hidden=state; export type Observed=typeof hidden; }`;
  const nestedClient =
    'import type {API} from "./main.js"; declare const value:API.Observed; const n:"active"=value;';
  assert.deepEqual(consume(declarations({ "main.ts": ref + nested }), nestedClient), []);
  const namespaceBuild = (keep: boolean) =>
    compileProject({
      entry: "main.ts",
      files: { "main.ts": marked("drop") + nested, "ops.tmacro": operations(keep) },
    });
  await assert.rejects(namespaceBuild(false), /published|exported/iu);
  assert.deepEqual(consume(declarations((await namespaceBuild(true)).expanded), nestedClient), []);
  const stable = `export namespace API { const hidden="fixed"; export type Observed=typeof hidden; }
    export namespace API { ${state} const hidden=state; }`;
  const merged = await compileProject({
    entry: "main.ts",
    files: { "main.ts": marked("drop") + stable, "ops.tmacro": operations(false) },
  });
  assert.deepEqual(
    consume(
      declarations(merged.expanded),
      'import type {API} from "./main.js"; const x:API.Observed="fixed";',
    ),
    [],
  );
  const privateBuild = await compileProject({
    entry: "main.ts",
    files: {
      "main.ts":
        marked("drop") +
        state +
        "const scratch=state; export const answer=42; export default state;",
      "ops.tmacro": operations(false),
    },
  });
  assert.deepEqual(
    consume(
      declarations(privateBuild.expanded),
      'import value,{answer} from "./main.js"; const n:42=answer; const unrefined:typeof value="active";',
    ),
    [],
  );
});

test("native published fields and parameters keep their actual caller and subclass types", async () => {
  const operations = (preserve: boolean) =>
    `${meta} export function drop(v:Quote<string>):Quote<number>{return quote{${preserve ? "(~{v},0)" : "0"}};}`;
  const state =
    'let state:"idle"|"active"="idle"; drop(state="active"); const snap=state;\r\n/* 🌱 */';
  const ref = "declare function drop(value:string):number;\n";
  const build = (body: string, preserve: boolean) =>
    compileProject({
      entry: "main.ts",
      files: { "main.ts": marked("drop") + state + body, "ops.tmacro": operations(preserve) },
    });
  const cases = [
    [
      "static field",
      "export class Store{static readonly snapshot=snap;}",
      'import {Store} from "./main.js"; const v:"active"=Store.snapshot;',
    ],
    [
      "instance field",
      "export class Store{readonly snapshot=snap;}",
      'import {Store} from "./main.js"; const v:"active"=new Store().snapshot;',
    ],
    [
      "protected field",
      "export class Store{protected readonly snapshot=snap;}",
      'import {Store} from "./main.js"; class Child extends Store{read() {const v:"active"=this.snapshot; return v;}}',
    ],
    [
      "computed field",
      "export const slot=Symbol();export class Store{readonly [slot]=snap;}",
      'import {Store,slot} from "./main.js"; const v:"active"=new Store()[slot];',
    ],
    [
      "getter result",
      "export class Store{get snapshot(){return snap;}}",
      'import {Store} from "./main.js"; const v:"active"=new Store().snapshot;',
    ],
    [
      "method result",
      "export class Store{read(){return snap;}}",
      'import {Store} from "./main.js"; const v:"active"=new Store().read();',
    ],
    [
      "function parameter",
      "export function f(arg=snap):number{return 42;}",
      'import {f} from "./main.js"; f("active");',
    ],
    [
      "method parameter",
      "export class Store{read(arg=snap):number{return 42;}}",
      'import {Store} from "./main.js"; new Store().read("active");',
    ],
    [
      "constructor parameter",
      "export class Store{constructor(private readonly scratch=snap){}}",
      'import {Store} from "./main.js"; new Store("active");',
    ],
    [
      "parameter property in a private constructor",
      "export class Store{private constructor(public readonly snapshot=snap){}}",
      'import type {Store} from "./main.js"; declare const s:Store; const v:"active"=s.snapshot;',
    ],
  ] as const;
  for (const [label, body, client] of cases) {
    assert.deepEqual(consume(declarations({ "main.ts": ref + state + body }), client), [], label);
    assert.ok(
      consume(
        declarations({ "main.ts": state.replace('drop(state="active");', "0;") + body }),
        client,
      ).some((d) => [2322, 2345].includes(d.code)),
      label,
    );
    await assert.rejects(
      build(body, false),
      /main\.ts:\d+:\d+:.*(?:public|published|exported|native)/iu,
      label,
    );
    assert.deepEqual(consume(declarations((await build(body, true)).expanded), client), [], label);
  }
  // A definite field, explicit broad parameter, erased private state and
  // hidden constructor input have the same observable native declarations.
  const stable = `export class Store {
    value!: "idle" | "active";
    private readonly scratch=snap;
    #alsoPrivate=snap;
    private constructor(arg=snap){}
    read(arg:"idle"|"active"=snap):number{return 42;}
    static create(){return new Store();}
  }`;
  const client =
    'import {Store} from "./main.js";const s=Store.create(); const v:"idle"|"active"=s.value; s.read("active"); s.read("idle");';
  assert.deepEqual(consume(declarations((await build(stable, false)).expanded), client), []);
});

test("unmapped anonymous class members remain part of their native published declaration", async () => {
  const ref = "declare function drop(v:string):number;\n";
  const prefix = 'let mode:"a"|"b"="a";drop(mode="b");const snap=mode;';
  const make = (keep: boolean) =>
    `${meta} export function drop(v:Quote<string>):Quote<number>{return quote{${keep ? "(~{v},0)" : "0"}};}`;
  for (const [api, client] of [
    [
      "export const Store=class{ readonly field=snap; static readonly stat=snap; };",
      'import {Store} from "./main.js";const x:"b"=new Store().field,y:"b"=Store.stat;',
    ],
    [
      "export function make(){return new class{readonly field=snap;};}",
      'import {make} from "./main.js";const x:"b"=make().field;',
    ],
  ] as const) {
    assert.deepEqual(consume(declarations({ "main.ts": ref + prefix + api }), client), []);
    assert.ok(
      consume(
        declarations({ "main.ts": prefix.replace('drop(mode="b");', "0;") + api }),
        client,
      ).some((d) => d.code === 2322),
    );
    const build = (keep: boolean) =>
      compileProject({
        entry: "main.ts",
        files: { "main.ts": marked("drop") + prefix + api, "ops.tmacro": make(keep) },
      });
    await assert.rejects(build(false), /main\.ts:\d+:\d+:.*(?:published|native)/iu);
    assert.deepEqual(consume(declarations((await build(true)).expanded), client), []);
  }
  // Deleting parentheses in strings would conflate these declarations.
  // The native parse keeps array-of-union apart from union-with-array.
  const selected =
    "const choices={a:[] as (1|2)[], b:1 as 1|2[]}; const group=choices[mode]; export function make(){return new class{readonly field=group;};}";
  const accept = 'import {make} from "./main.js"; const v:1|2[]=make().field;';
  assert.deepEqual(consume(declarations({ "main.ts": ref + prefix + selected }), accept), []);
  assert.ok(
    consume(
      declarations({ "main.ts": prefix.replace('drop(mode="b");', "0;") + selected }),
      accept,
    ).some((d) => d.code === 2322),
  );
  const shapeBuild = (keep: boolean) =>
    compileProject({
      entry: "main.ts",
      files: { "main.ts": marked("drop") + prefix + selected, "ops.tmacro": make(keep) },
    });
  await assert.rejects(shapeBuild(false), /published|native/iu);
  assert.deepEqual(consume(declarations((await shapeBuild(true)).expanded), accept), []);
  const wide = await compileProject({
    entry: "main.ts",
    files: {
      "main.ts":
        marked("drop") + prefix + 'export const Store=class{readonly field:"a"|"b"=snap;};',
      "ops.tmacro": make(false),
    },
  });
  assert.deepEqual(
    consume(
      declarations(wide.expanded),
      'import {Store} from "./main.js"; const v:"a"|"b"=new Store().field;',
    ),
    [],
  );
});

test("native callable-object publications keep behavior and inferred assignment properties", async (t) => {
  const state = 'let mode:"a"|"b"="a";drop(mode="b");';
  const ref = "declare function drop(v:string):number;\n";
  const op = (preserve: boolean) =>
    `${meta} export function drop(v:Quote<string>):Quote<number>{return quote{${preserve ? "(~{v},0)" : "0"}};}`;
  for (const [body, client] of [
    [
      'export function config(){return "ok";}config.version=mode as typeof mode;',
      'import {config} from "./main.js";const v:"b"=config.version;config();',
    ],
    [
      'export const config=()=>"ok";config.version=mode as typeof mode;',
      'import {config} from "./main.js";const v:"b"=config.version;config();',
    ],
    [
      'const config=()=>"ok";config.version=mode as typeof mode;export {config as feature};',
      'import {feature} from "./main.js";const v:"b"=feature.version;feature();',
    ],
    [
      'const config=()=>"ok";config.version=mode as typeof mode;export type Shape=typeof config;',
      'import type {Shape} from "./main.js";declare const c:Shape;const v:"b"=c.version;c();',
    ],
  ] as const) {
    assert.deepEqual(consume(declarations({ "main.ts": ref + state + body }), client), []);
    assert.ok(
      consume(
        declarations({ "main.ts": state.replace('drop(mode="b");', "0;") + body }),
        client,
      ).some((d) => d.code === 2322),
    );
    const build = (preserve: boolean) =>
      compileProject({
        entry: "main.ts",
        files: { "main.ts": marked("drop") + state + body, "ops.tmacro": op(preserve) },
      });
    await assert.rejects(build(false), /main\.ts:\d+:\d+:.*(?:published|native)/iu);
    assert.deepEqual(consume(declarations((await build(true)).expanded), client), []);
  }
  const stable = buildFixture(t, {
    "ops.tmacro": op(false),
    "main.ts":
      marked("drop") +
      state +
      'export const config=()=>"ok";config.version=3;console.log(config(),config.version);',
  });
  const built = stable.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(stable.app().stdout.trim(), "ok 3");
});

test("native global and module augmentations publish types even with no exports", async () => {
  const ref = "export {};declare function drop(v:string):number;\n";
  const state = 'let mode:"a"|"b"="a";drop(mode="b");const snap=mode;\n';
  const op = (preserve: boolean) =>
    `${meta} export function drop(v:Quote<string>):Quote<number>{return quote{${preserve ? "(~{v},0)" : "0"}};}`;
  for (const [api, client, extra] of [
    [
      "declare global{interface MprogPublished{value:typeof snap;}}",
      'import "./main.js";declare const x:MprogPublished;const v:"b"=x.value;',
      {},
    ],
    [
      'import "./base.js";declare module "./base.js"{interface Item{value:typeof snap;}}',
      'import "./main.js";import type {Item} from "./base.js";declare const x:Item;const v:"b"=x.value;',
      { "base.ts": "export interface Item{name:string;}" },
    ],
  ] as const) {
    const sources: Files = extra;
    const ordinary = declarations(
      { ...sources, "main.ts": ref + state + api },
      ({ program, checker }) => {
        const source = requireSourceFile(program, absolute("main.ts"));
        const module = checker.getSymbolAtLocation(source);
        assert.ok(module);
        assert.equal(checker.getExportsOfModule(module).length, 0);
        assert.equal(source.moduleAugmentations?.length, 1);
      },
    );
    assert.deepEqual(consume(ordinary, client), []);
    assert.ok(
      consume(
        declarations({ ...sources, "main.ts": ref + state.replace('drop(mode="b");', "0;") + api }),
        client,
      ).some((d) => d.code === 2322),
    );
    const build = (preserve: boolean) =>
      compileProject({
        entry: "main.ts",
        files: { ...sources, "main.ts": marked("drop") + state + api, "ops.tmacro": op(preserve) },
      });
    await assert.rejects(build(false), /main\.ts:\d+:\d+:.*(?:published|exported|native)/iu);
    assert.deepEqual(consume(declarations((await build(true)).expanded), client), []);
  }
  // An augmentation's existence does not expose unrelated private locals.
  const stable = await compileProject({
    entry: "main.ts",
    files: {
      "main.ts":
        marked("drop") + state + 'declare global{interface MprogPublished{value:"a"|"b";}}',
      "ops.tmacro": op(false),
    },
  });
  assert.deepEqual(
    consume(
      declarations(stable.expanded),
      'import "./main.js";declare let x:MprogPublished;x.value="a";x.value="b";',
    ),
    [],
  );
});

function nativeMixinBases(emitted: Files) {
  return withNative(emitted, "main.d.ts", ({ program, checker }) => {
    const source = requireSourceFile(program, absolute("main.d.ts"));
    return source.statements.filter(ast.isClassDeclaration).map((c) => {
      const clause = c.heritageClauses?.find((h) => h.token === ast.SyntaxKind.ExtendsKeyword);
      assert.ok(clause?.types[0] && ast.isExpressionWithTypeArguments(clause.types[0]));
      const declaration = checker
        .getSymbolAtLocation(clause.types[0].expression)
        ?.valueDeclaration?.resolve();
      assert.ok(declaration && ast.isVariableDeclaration(declaration) && declaration.type);
      return { name: declaration.name.getText(), start: declaration.getStart() };
    });
  });
}

test("native mixed-in classes retain synthesized base types under their actual heritage bindings", async (t) => {
  const body = `const base=<T>(v:T)=>class{get value(){return v;}};
    export const Store_base="reserved" as const; export const answer=two();
    export class Store extends base("ok" as const){} export class Other extends base(42 as const){}`;
  const client =
    'import {Store,Other,Store_base,answer} from "./main.js";const a:"ok"=new Store().value,b:42=new Other().value,c:"reserved"=Store_base,n:number=answer;';
  const native = declarations({ "main.ts": "declare function two():number;" + body });
  assert.deepEqual(consume(native, client), []);
  assert.equal(new Set(nativeMixinBases(native).map((d) => d.start)).size, 2);
  const files = {
    "main.ts": marked("two") + body,
    "ops.tmacro": `${meta} export function two():Quote<number>{return quote{2};}`,
  };
  assert.deepEqual(
    consume(declarations((await compileProject({ entry: "main.ts", files })).expanded), client),
    [],
  );
  const fixture = buildFixture(t, {
    ...files,
    "main.ts":
      files["main.ts"] + ";console.log(new Store().value,new Other().value,Store_base,answer);",
  });
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  assert.equal(fixture.app().stdout.trim(), "ok 42 reserved 2");
});

test("erasing a marked import may rename a native mixin helper without changing its base type", async () => {
  const body =
    'const mix=<T>(v:T)=>class{readonly value=v;};export class Store extends mix("ok" as const){}';
  const use = "export const n=Store_base();" + body;
  const native = declarations({
    "lib.ts": "export declare function two():number;",
    "main.ts": 'import {two as Store_base} from "./lib.js";' + use,
  });
  const built = await compileProject({
    entry: "main.ts",
    files: {
      "main.ts": marked("two as Store_base") + use,
      "ops.tmacro": `${meta} export function two():Quote<number>{return quote{2};}`,
    },
  });
  const after = declarations(built.expanded);
  assert.notEqual(nativeMixinBases(native)[0].name, nativeMixinBases(after)[0].name);
  const client = 'import {Store,n} from "./main.js";const v:"ok"=new Store().value,k:number=n;';
  assert.deepEqual(consume(native, client), []);
  assert.deepEqual(consume(after, client), []);
});

test("a synthesized mixin base cannot publish a different inherited field after expansion", async () => {
  const ref = "declare function drop(v:string):number;";
  const state = 'let mode:"idle"|"active"="idle";drop(mode="active");const snap=mode;';
  const mix = "const mix=()=>class{readonly value=snap;};";
  for (const [exp, client] of [
    [
      "export class Store extends mix(){}",
      'import {Store} from "./main.js";const v:"active"=new Store().value;',
    ],
    [
      "export default class extends mix(){}",
      'import Store from "./main.js";const v:"active"=new Store().value;',
    ],
  ] as const) {
    const body = state + mix + exp;
    assert.deepEqual(consume(declarations({ "main.ts": ref + body }), client), []);
    assert.ok(
      consume(declarations({ "main.ts": body.replace('drop(mode="active");', "0;") }), client).some(
        (d) => d.code === 2322,
      ),
    );
    const build = (keep: boolean) =>
      compileProject({
        entry: "main.ts",
        files: {
          "main.ts": marked("drop") + body,
          "ops.tmacro": `${meta} export function drop(v:Quote<string>):Quote<number>{return quote{${keep ? "(~{v},0)" : "0"}};}`,
        },
      });
    await assert.rejects(build(false), /main\.ts:\d+:\d+:.*changed.*published/iu);
    assert.deepEqual(consume(declarations((await build(true)).expanded), client), []);
  }
});

test("an anonymous default factory publishes its actual native return without a synthetic source name", async () => {
  const body = `export default function<T>(value:T){return new class{readonly field=value;};}`;
  const client =
    'import create,{answer} from "./main.js";const v:"ok"=create("ok" as const).field;const n:number=answer;';
  const source = `export const answer=two();\r\n/* 🌱 */ ${body}`;
  const ordinary = declarations(
    { "main.ts": `declare function two():number;\n${source}` },
    ({ program, checker }) => {
      const file = requireSourceFile(program, absolute("main.ts"));
      const declaration = file.statements.find((n) => ast.isFunctionDeclaration(n) && !n.name);
      assert.ok(declaration && ast.isFunctionDeclaration(declaration));
      const module = checker.getSymbolAtLocation(file);
      assert.ok(module);
      const symbol = checker.getSymbolOfDeclaration(declaration);
      assert.ok(checker.getExportsOfModule(module).some((s) => s.id === symbol.id));
    },
  );
  assert.deepEqual(consume(ordinary, client), []);
  const built = await compileProject({
    entry: "main.ts",
    files: {
      "main.ts": marked("two") + source,
      "ops.tmacro": `${meta} export function two():Quote<number>{return quote{2};}`,
    },
  });
  assert.deepEqual(consume(declarations(built.expanded), client), []);
});

test("an anonymous default factory cannot disguise a changed synthetic native return field", async () => {
  const state = 'let mode:"idle"|"active"="idle";drop(mode="active");const snap=mode;\r\n/* 🌱 */';
  const body = "export default function(){return new class{readonly field=snap;};}";
  const client = 'import create from "./main.js";const v:"active"=create().field;';
  assert.deepEqual(
    consume(
      declarations({ "main.ts": "declare function drop(v:string):number;" + state + body }),
      client,
    ),
    [],
  );
  assert.ok(
    consume(
      declarations({ "main.ts": state.replace('drop(mode="active");', "0;") + body }),
      client,
    ).some((d) => d.code === 2322),
  );
  const build = (preserve: boolean) =>
    compileProject({
      entry: "main.ts",
      files: {
        "main.ts": marked("drop") + state + body,
        "ops.tmacro": `${meta} export function drop(v:Quote<string>):Quote<number>{return quote{${preserve ? "(~{v},0)" : "0"}};}`,
      },
    });
  await assert.rejects(build(false), /main\.ts:\d+:\d+:.*changed.*published/iu);
  assert.deepEqual(consume(declarations((await build(true)).expanded), client), []);
});

const unreadState = 'let mode:"idle"|"active"="idle";drop(mode="active");const snap=mode;';
// Match the empty module marker that replaces a marked import.
const unreadRef = "export {};declare function drop(v:string):number;";
const unreadMacro = (keep: boolean) =>
  `${meta} export function drop(v:Quote<string>):Quote<number>{return quote{${keep ? "(~{v},0)" : "0"}};}`;
const unreadBuild = (body: string, keep: boolean) =>
  compileProject({
    entry: "main.ts",
    files: { "main.ts": marked("drop") + body, "ops.tmacro": unreadMacro(keep) },
  });

test("native-unread private helpers do not make their hidden inferred return public", async () => {
  for (const [name, body] of [
    ["unused", unreadState + "function unused(){return snap;}"],
    ["unused", unreadState + "const unused=()=>snap;"],
    ["unused", unreadState + "export class C{private unused(){return snap;}}"],
    ["#unused", unreadState + "export class C{#unused(){return snap;}}"],
    ["unused", `function unused(){${unreadState}return snap;}`],
  ] as const) {
    const source = body + "export const answer=42;";
    const ordinary = declarations({ "main.ts": unreadRef + source }, ({ program }) => {
      const file = requireSourceFile(program, absolute("main.ts"));
      assert.ok(
        program
          .getSuggestionDiagnostics(file.fileName)
          .some((d) => d.code === 6133 && file.text.slice(d.pos, d.end) === name),
        name,
      );
    });
    const bare = declarations({
      "main.ts": `export {};${source.replace('drop(mode="active");', "0;")}`,
    });
    assert.deepEqual(bare, ordinary);
    const built = await unreadBuild(source, false);
    assert.deepEqual(declarations(built.expanded), ordinary);
    assert.deepEqual(consume(ordinary, 'import {answer} from "./main.js";const n:42=answer;'), []);
  }
});

test("used private helpers still preserve their published, captured or ordinary native consumer", async (t) => {
  for (const [expose, client] of [
    [
      "function read(){return snap;}export type API=typeof read;",
      'import type {API} from "./main.js";declare const f:API;const v:"active"=f();',
    ],
    [
      "function read(){return snap;}export type View=ReturnType<typeof read>;",
      'import type {View} from "./main.js";declare const x:View;const v:"active"=x;',
    ],
    [
      "const read=()=>snap;export function get(){return read;}",
      'import {get} from "./main.js";const v:"active"=get()();',
    ],
    [
      "export class C{private static read(){return snap;}static get(){return ()=>this.read();}}",
      'import {C} from "./main.js";const v:"active"=C.get()();',
    ],
  ] as const) {
    const body = unreadState + expose;
    assert.deepEqual(consume(declarations({ "main.ts": unreadRef + body }), client), []);
    assert.ok(
      consume(declarations({ "main.ts": body.replace('drop(mode="active");', "0;") }), client).some(
        (d) => d.code === 2322,
      ),
    );
    await assert.rejects(unreadBuild(body, false), /changed.*(?:public|return|type)/iu);
    assert.deepEqual(consume(declarations((await unreadBuild(body, true)).expanded), client), []);
  }
  // An unread class *name* says nothing about the side effects of its static
  // block. This method genuinely escapes without an explicit class read.
  const staticEscape =
    unreadState +
    `const store:{read?:()=>string}={};class Unused {private static read(){return snap;}static{store.read=this.read;}}console.log(store.read?.());export const answer=42;`;
  declarations({ "main.ts": unreadRef + staticEscape }, ({ program }) => {
    const source = requireSourceFile(program, absolute("main.ts"));
    const suggestions = program.getSuggestionDiagnostics(source.fileName);
    assert.ok(
      suggestions.some((d) => d.code === 6196 && source.text.slice(d.pos, d.end) === "Unused"),
    );
    assert.ok(
      !suggestions.some((d) => d.code === 6133 && source.text.slice(d.pos, d.end) === "read"),
    );
  });
  await assert.rejects(unreadBuild(staticEscape, false), /changed.*(?:return|type)/iu);
  const retained = buildFixture(t, {
    "main.ts": marked("drop") + staticEscape,
    "ops.tmacro": unreadMacro(true),
  });
  const result = retained.build();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(retained.app().stdout.trim(), "active");
  const selection =
    unreadState +
    'function read(){return snap;}declare function take(s:"active"):number;declare function take(s:"idle"):number;take(read());export const answer=42;';
  await assert.rejects(unreadBuild(selection, false), /changed.*(?:public|return|type)|overload/iu);
  assert.deepEqual(
    consume(
      declarations((await unreadBuild(selection, true)).expanded),
      'import {answer} from "./main.js";const v:42=answer;',
    ),
    [],
  );
});

function publishedVariableType(files: Files, file: string, name: string) {
  return withNative(files, file, ({ program }) => {
    const source = requireSourceFile(program, absolute(file));
    for (const s of source.statements) {
      if (!ast.isVariableStatement(s)) {
        continue;
      }
      for (const d of s.declarationList.declarations) {
        if (ast.isIdentifier(d.name) && d.name.text === name && d.type) {
          return d.type.getText();
        }
      }
    }
    throw new Error(`Missing ${name} in native declaration ${file}`);
  });
}

test("an exported nested record keeps its native method and declaration after a genuine structural seal", async (t) => {
  const body = `const cold={read(n:number):number{return n+10}},hot={read(n:number):number{return n+20}};
    const variants={cool:{pipeline:{selected:{exec:cold}},backup:hot},hot:{pipeline:{selected:{exec:hot}},backup:cold}};
    let state:"cool"|"hot"="cool";drop(state="hot");const chosen=id(variants[state]);export const pipeline=chosen.pipeline;`;
  const entry =
    'import {pipeline as tree} from "./model.js";const route=tree.selected;export const value=route.exec.read(5); console.log(value);';
  const native = (retain: boolean) =>
    declarations(
      {
        "main.ts": entry,
        "model.ts":
          "declare function id<T>(x:T):T;declare function drop<T>(x:T):number;" +
          (retain ? body : body.replace('drop(state="hot");', "0;")),
      },
      ({ program, checker }) => {
        const file = requireSourceFile(program, absolute("main.ts"));
        const selected = (n: ast.Node): ast.CallExpression | undefined =>
          ast.isCallExpression(n) && n.expression.getText() === "route.exec.read"
            ? n
            : n.forEachChild(selected);
        const call = selected(file);
        assert.ok(call);
        const d = checker.getResolvedSignature(call).declaration?.resolve();
        assert.ok(d && ast.isMethodDeclaration(d));
        assert.match(d.getText(), retain ? /n\+20/u : /n\+10/u);
      },
    );
  const before = native(true);
  const dropped = native(false);
  assert.equal(
    publishedVariableType(before, "model.d.ts", "pipeline"),
    publishedVariableType(dropped, "model.d.ts", "pipeline"),
  );
  const files = (retain: boolean) => ({
    "main.ts": entry,
    "model.ts": marked("drop, id") + body,
    "ops.tmacro": `${meta} export function id<T>(v:Quote<T>):Quote<T>{return v;} export function drop<T>(v:Quote<T>):Quote<number>{return quote{${retain ? "(~{v},0)" : "0"}};}`,
  });
  await assert.rejects(
    compileProject({ entry: "main.ts", files: files(false) }),
    /main\.ts:\d+:\d+:.*selected native method/u,
  );
  const built = await compileProject({ entry: "main.ts", files: files(true) });
  const after = declarations(built.expanded);
  assert.equal(
    publishedVariableType(before, "model.d.ts", "pipeline"),
    publishedVariableType(after, "model.d.ts", "pipeline"),
  );
  const client =
    'import {pipeline} from "./model.js"; const k:number=pipeline.selected.exec.read(5);\n// @ts-expect-error Wrong argument must remain invalid.\npipeline.selected.exec.read("bad");';
  assert.deepEqual(consume(before, client), []);
  assert.deepEqual(consume(after, client), []);
  const run = buildFixture(t, files(true));
  const compiled = run.build();
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.equal(run.app().stdout.trim(), "25");
});

// This builder deliberately returns a real structural subtype. Its callers
// must keep the original public seal, including its external bindings.
const projectedId =
  "export function view<T extends object>(v:Quote<T>):Quote<T>{return quote{({...~{v}, implementationDetail:true})};}";
test("a native declaration may print the same local record as an inline type or a value query", async (t) => {
  const body =
    "const val={fn(n:number){return n+1}};export const out=id(val);console.log(out.fn(5));";
  const snapshot = (files: Files) =>
    declarations(files, ({ program, checker }) => {
      const source = requireSourceFile(program, absolute("main.ts"));
      const types = new Map<string, number>();
      for (const s of source.statements) {
        if (!ast.isVariableStatement(s)) {
          continue;
        }
        for (const d of s.declarationList.declarations) {
          if (ast.isIdentifier(d.name)) {
            types.set(d.name.text, checker.getTypeAtLocation(d.name).id);
          }
        }
      }
      assert.ok(types.has("val"));
      assert.equal(
        types.get("val"),
        types.get("out"),
        "native type identity within this checker, not spellings across checkers",
      );
    });
  const api = { "main.ts": `declare function id<T>(x:T):T;${body}` };
  const before = snapshot(api);
  assert.match(publishedVariableType(before, "main.d.ts", "out"), /fn\(n: number\): number/u);
  const client = 'import {out} from "./main.js";const six:number=out.fn(5);';
  const wrong = 'import {out} from "./main.js";out.fn("wrong");';
  const files = {
    "main.ts": marked("view as id") + body,
    "ops.tmacro": `${meta}${projectedId}`,
  };
  const built = await compileProject({ entry: "main.ts", files });
  const after = snapshot(built.expanded);
  assert.match(publishedVariableType(after, "main.d.ts", "out"), /typeof val/u);
  assert.equal(
    publishedVariableType(before, "main.d.ts", "out"),
    publishedVariableType(after, "main.d.ts", "val"),
  );
  for (const declarations of [before, after]) {
    assert.deepEqual(consume(declarations, client), []);
    assert.deepEqual(
      consume(declarations, wrong).map((d) => d.code),
      [2345],
    );
  }
  const run = buildFixture(t, files);
  const compiled = run.build();
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.equal(run.app().stdout.trim(), "6");
});

test("a local value query cannot conceal a change of the private declaration in a record's public method", async () => {
  const nominal = "export class Token{private readonly brand=1;read():number{return this.brand;}}";
  const sources = { "hot.ts": nominal, "cold.ts": nominal };
  const body = `import {Token as Hot} from "./hot.js";import {Token as Cold} from "./cold.js";
    const rows={ hot:{fn(n:Hot):number{return n.read()+1}}, cold:{fn(n:Cold):number{return n.read()-1}} };
    let mode:"cold"|"hot"="cold";drop(mode="hot");const val=rows[mode];export const out=id(val);`;
  const client = (source: string) =>
    `import {Token} from "./${source}.js";import {out} from "./main.js";const n:number=out.fn(new Token());`;
  const decls = "declare function drop<T>(x:T):number;declare function id<T>(x:T):T;";
  const native = (source: string) => declarations({ ...sources, "main.ts": decls + source });
  const hot = native(body);
  const cold = native(body.replace('drop(mode="hot");', "0;"));
  assert.deepEqual(consume(hot, client("hot")), []);
  assert.deepEqual(
    consume(hot, client("cold")).map((d) => d.code),
    [2345],
  );
  assert.deepEqual(
    consume(cold, client("hot")).map((d) => d.code),
    [2345],
  );
  const build = (retain: boolean) =>
    compileProject({
      entry: "main.ts",
      files: {
        ...sources,
        "main.ts": marked("drop,view as id") + body,
        "ops.tmacro":
          meta +
          `${projectedId}export function drop<T>(v:Quote<T>):Quote<number>{return quote{${retain ? "(~{v},0)" : "0"}};}`,
      },
    });
  await assert.rejects(build(false), /(?:changed|authentic|native result)/u);
  const after = declarations((await build(true)).expanded);
  assert.deepEqual(consume(after, client("hot")), []);
  assert.deepEqual(
    consume(after, client("cold")).map((d) => d.code),
    [2345],
  );
});

for (const [label, imports, type, argument, result] of [
  ["global", "", "Date", "new Date(6)", "d.getTime()"],
  ["namespace", 'import * as M from "./model.js";', "M.Model", "new M.Model()", "d.read()"],
  [
    "import type",
    'import {make} from "./model.js";',
    'import("./model.js").Model',
    "make()",
    "d.read()",
  ],
]) {
  test(`a local value query preserves the ${label} binding in a published method`, async (t) => {
    // The dependency's first import disappears on expansion. Its module
    // binding must survive even though its first token changes.
    const modules = (macro: boolean): Files =>
      imports
        ? {
            "model.ts": `${macro ? marked("id") : ""}
              export class Model {private readonly n=${macro ? "id(6)" : "6"}; read(){return this.n}}
              export function make(){return new Model()}`,
          }
        : {};
    const body = `${imports}
      const val={fn(d:${type}){return ${result}}, field:(d:${type})=>${result}};
      export const out=id(val);
      console.log(out.fn(${argument})+out.field(${argument}));`;
    const before = declarations({
      ...modules(false),
      "main.ts": `declare function id<T>(x:T):T;${body}`,
    });
    const client = `${imports}import {out} from "./main.js";
      const n:number=out.fn(${argument})+out.field(${argument});
      type Narrow=${type} & {extra:number};
      const method:typeof out.fn=(d:Narrow)=>d.extra;
      // @ts-expect-error Function properties must still reject narrower parameters.
      const field:typeof out.field=(d:Narrow)=>d.extra;`;
    const wrong = imports
      ? 'import {Model} from "./other.js";import {out} from "./main.js";out.fn(new Model());'
      : 'import {out} from "./main.js";out.fn(6);';
    function check(api: Files) {
      assert.deepEqual(consume(api, client), []);
      assert.deepEqual(
        consume(
          {
            ...api,
            "other.d.ts": "export declare class Model {private readonly n; read():number}",
          },
          wrong,
        ).map((d) => d.code),
        [2345],
      );
    }
    check(before);
    const files = {
      ...modules(true),
      "main.ts": marked("view as id") + body,
      "ops.tmacro": `${meta}${projectedId}export function id<T>(v:Quote<T>):Quote<T>{return v;}`,
    };
    const run = buildFixture(t, files);
    const compiled = run.build();
    assert.equal(compiled.status, 0, compiled.stderr);
    const app = run.app();
    assert.equal(app.status, 0, app.stderr);
    assert.equal(app.stdout.trim(), "12");
    const built = await compileProject({ entry: "main.ts", files });
    const after = declarations(built.expanded);
    assert.match(publishedVariableType(after, "main.d.ts", "out"), /typeof val/u);
    check(after);
  });
}

test("an exact stable object keeps TypeScript's own rest-tuple publication", (t) => {
  const body = `
    const args={
      dates(...values:[first:Date,...tail:Date[]]){return values.length;},
      pair(options:[amount:number,label:string]){return options[0]+options[1].length;}
    };
    export const api=id(args);
    console.log(api.dates(new Date(),new Date()),api.pair([4,"a"]));`;
  const before = declarations({ "main.ts": "declare function id<T>(x:T):T;" + body });
  const forced = declarations({ "main.ts": body.replace("id(args)", "(args as typeof args)") });
  assert.notEqual(
    publishedVariableType(before, "main.d.ts", "api"),
    publishedVariableType(forced, "main.d.ts", "api"),
    "an unnecessary type query changes native declaration serialization",
  );
  const valid =
    'import {api} from "./main.js";const n:number=api.dates(new Date())+api.pair([42,"a"]);';
  const wrong = 'import {api} from "./main.js";api.dates(42);';
  function check(api: Files) {
    assert.deepEqual(consume(api, valid), []);
    assert.deepEqual(
      consume(api, wrong).map((d) => d.code),
      [2345],
    );
  }
  check(before);
  check(forced);
  const run = buildFixture(t, {
    "main.ts": marked("id") + body,
    "ops.tmacro": meta + "export function id<T>(v:Quote<T>):Quote<T>{return v;}",
  });
  const compiled = run.build();
  assert.equal(compiled.status, 0, compiled.stderr);
  const expanded = run.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  const after = declarations({ "main.ts": expanded.stdout });
  assert.equal(
    publishedVariableType(after, "main.d.ts", "api"),
    publishedVariableType(before, "main.d.ts", "api"),
  );
  check(after);
  const app = run.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "2 5");
});

test("nested calls can preserve a native object's generic tuple method and private parameter", (t) => {
  const model = `export class Stamp { #value=40; read(){return this.#value;} }
    export const registry={score<K extends string>(...p:[key:K, stamp:Stamp,...rest:Stamp[]]):[K,number]{
      return [p[0],p[1].read()+p.length-2];
    }};
    export function make(){return registry;}`;
  const body = `import {Stamp, registry as actual, make} from "./model.js";
    const registry={score(k:number){return k;}};
    const local={bias:2, score<K extends string>(...p:[key:K, stamp:Stamp,...rest:Stamp[]]):[K,number]{
      return [p[0],this.bias+p[1].read()+p.length-2];
    }};
    export const nested=id(id(local)), fromFactory=id(make());
    console.log(nested.score("qa",new Stamp()).join(":"),fromFactory===actual,registry.score(42));`;
  const files = {
    "model.ts": model,
    "main.ts": marked("id") + body,
    "ops.tmacro": meta + "export function id<T>(v:Quote<T>):Quote<T>{return v;}",
  };
  const source = buildFixture(t, files);
  const before = declarations({
    "model.ts": model,
    "main.ts": "declare function id<T>(v:T):T;" + body,
  });
  const valid = `import {nested,fromFactory} from "./main.js";import {Stamp} from "./model.js";
    const n:["x",number]=nested.score("x",new Stamp());const r:["y",number]=fromFactory.score("y",new Stamp());`;
  const wrong =
    'import {nested,fromFactory} from "./main.js";class Stamp{#value=40;read(){return this.#value;}}nested.score("x",new Stamp());fromFactory.score("x",new Stamp());';
  function check(types: Files) {
    assert.deepEqual(consume(types, valid), []);
    const rejected = consume(types, wrong);
    assert.equal(rejected.length, 2);
    for (const diagnostic of rejected) {
      assert.match(diagnostic.text, /private/u);
    }
  }
  check(before);
  const expanded = source.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  const after = declarations({ "model.ts": model, "main.ts": expanded.stdout });
  check(after);
  for (const name of ["nested", "fromFactory"]) {
    assert.equal(
      publishedVariableType(after, "main.d.ts", name),
      publishedVariableType(before, "main.d.ts", name),
    );
  }
  const built = source.build();
  assert.equal(built.status, 0, built.stderr);
  const app = source.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "qa:42 true 42");
});

test("a namespace export can name an exact anonymous factory result", (t) => {
  const run = buildFixture(t, {
    "ops.tmacro": meta + "export function id<T>(v:Quote<T>):Quote<T>{return v;}",
    "library.ts": `export const actions={sum(...p:[n:number,...rest:number[]]){return p.reduce((a,b)=>a+b)}};
      export function load(){return actions;}`,
    "barrel.ts": 'export * as shelf from "./library.js";',
    "main.ts":
      marked("id") +
      `import * as store from "./barrel.js";
      export const tools=id(store.shelf.load());console.log(tools.sum(19,23));`,
  });
  const built = run.build();
  assert.equal(built.status, 0, built.stderr);
  const app = run.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "42");
});

test("an ordinary exported factory can name its private result without importing its backing value", (t) => {
  const model = `export class Stamp{ #n=40; value(){return this.#n;} }
    const hidden={score<K extends string>(...p:[key:K,value:Stamp,...tail:Stamp[]]):[K,number]{
      return [p[0],p[1].value()+p.length-2];
    }};
    let calls=0;export function load(){calls++;return hidden;}export function count(){return calls;}`;
  const body = `import {load as produce,Stamp,count} from "./library.js";
    export const api=id(produce());console.log(api.score("ok",new Stamp(),new Stamp(),new Stamp()).join(":"),count());`;
  const before = declarations({
    "library.ts": model,
    "main.ts": "declare function id<T>(x:T):T;" + body,
  });
  const app = buildFixture(t, {
    "library.ts": model,
    "ops.tmacro": meta + "export function id<T>(x:Quote<T>):Quote<T>{return x;}",
    "main.ts": marked("id") + body,
  });
  const expanded = app.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  const after = declarations({ "library.ts": model, "main.ts": expanded.stdout });
  const client = `import {api} from "./main.js";import {Stamp} from "./library.js";const v:["ok",number]=api.score("ok",new Stamp());
    // @ts-expect-error No structurally similar private stamp is the real Stamp.
    api.score("ok",{value(){return 40;}});`;
  for (const api of [before, after]) {
    assert.deepEqual(consume(api, client), []);
  }
  assert.equal(
    publishedVariableType(after, "main.d.ts", "api"),
    publishedVariableType(before, "main.d.ts", "api"),
  );
  const built = app.build();
  assert.equal(built.status, 0, built.stderr);
  const ran = app.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "ok:42 1");
});

const privateFactory = `const hidden={read(...p:[s:string,...r:string[]]){return "ok" as const}};
  export function load(){return hidden;}`;
for (const [label, model, call, expected, shadow] of [
  [
    "overloaded",
    `const hot={read(...p:[s:string,...r:string[]]){return "hot" as const}},
    cold={read(...p:[n:number,...r:number[]]){return "cold" as const}};
    export function load(k:"hot"):typeof hot;export function load(k:"cold"):typeof cold;
    export function load(k:"hot"|"cold"){return k==="hot"?hot:cold;}`,
    'load("hot")',
    "hot",
    "",
  ],
  [
    "generic",
    `export function load<T extends string>(k:T){return {key:k,read(...p:[s:T,...r:T[]]){return p[0]}}}`,
    'load("hot" as const)',
    "hot",
    "",
  ],
  ["unnamed callee", privateFactory, "(()=>load())()", "ok", ""],
  ["shadowed utility", privateFactory, "load()", "ok", "type ReturnType<T>={lie:true};"],
]) {
  test(`an unsafe ReturnType factory recipe fails closed: ${label}`, (t) => {
    const pre = `import {load} from "./library.js";${shadow}`;
    const native = (value: string) =>
      declarations({ "library.ts": model, "main.ts": pre + "export const api=" + value + ";" });
    const client = `import {api} from "./main.js";const result:"${expected}"=api.read("hot");`;
    assert.deepEqual(consume(native(call), client), []);
    if (label !== "unnamed callee") {
      assert.ok(
        consume(native("(null! as ReturnType<typeof load>)"), client).length,
        "the blindly applied factory utility changes the detached caller",
      );
    }
    const app = buildFixture(t, {
      "library.ts": model,
      "main.ts": marked("id") + pre + `export const api=id(${call});`,
      "ops.tmacro": meta + "export function id<T>(x:Quote<T>):Quote<T>{return x;}",
    });
    const built = app.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, /declared result type.*nameable/iu);
  });
}

test("using a genuine factory signature does not authorize an erroneous generated value", (t) => {
  const app = buildFixture(t, {
    "library.ts": privateFactory,
    "main.ts": marked("bad") + 'import {load} from "./library.js";export const api=bad(load());',
    "ops.tmacro":
      meta +
      `export function bad<T>(value:Quote<T>):Quote<T>{return quote{({read:()=>42})} as unknown as Quote<T>;}`,
  });
  const built = app.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(built.stderr, /assignable|overload/iu);
});

test("a direct const result cannot hide a changed selection or expose a structural subtype", (t) => {
  const app = (retain: boolean) =>
    buildFixture(t, {
      "main.ts":
        marked("id, gate, view") +
        `
      const rows={cold:{read(){return 11}},hot:{read(){return 42}}};
      let mode:"cold"|"hot"="cold";gate(mode="hot");
      const args=rows[mode];export const api=id(args);
      const extra={read:args.read,privateDetail:99};export const limited=view(extra);
      console.log(api.read(),limited.read());`,
      "ops.tmacro": `${meta}export function id<T>(v:Quote<T>):Quote<T>{return v;}
      export function gate<T>(v:Quote<T>):Quote<number>{return quote{${retain ? "(~{v}, 0)" : "0"}};}
      export function view(v:Quote<{read():number}>):Quote<{read():number}>{return v;}`,
    });
  const bad = app(false).build();
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stderr, /main\.ts:\d+:\d+:.*(?:selected native|signature|instantiation)/iu);
  const good = app(true);
  const expanded = good.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  const emitted = declarations({ "main.ts": expanded.stdout });
  const leak = 'import {limited} from "./main.js"; limited.privateDetail;';
  assert.deepEqual(
    consume(emitted, leak).map((d) => d.code),
    [2339],
  );
  const built = good.build();
  assert.equal(built.status, 0, built.stderr);
  const run = good.app();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "42 42");
});

test("exact sequenced, invoked and imported object results keep native public aliases and tuple signatures", (t) => {
  const model = "export const imported={count(...v:[n:number,...rest:number[]]){return v.length}};";
  const body = `
    import {imported} from "./model.js";
    const local={count(...v:[n:number,...rest:number[]]){return v.length+1}};
    type Local=typeof local;
    export interface Named {count(...n:[first:number,...rest:number[]]):number;}
    const named:Named=local;
    export const sequenced=seq(local), invoked=invoke(local), fromModule=id(imported);
    export const alias=id<Local>(local), namedResult=id<Named>(named);
    console.log(sequenced.count(1),invoked.count(1),fromModule.count(1),alias.count(1),namedResult.count(1));`;
  const names = ["sequenced", "invoked", "fromModule", "alias", "namedResult"];
  const decl = "declare function id<T>(v:T):T;declare const seq:typeof id,invoke:typeof id;";
  const before = declarations({ "main.ts": decl + body, "model.ts": model });
  const run = buildFixture(t, {
    "main.ts": marked("id,seq,invoke") + body,
    "model.ts": model,
    "ops.tmacro": `${meta}
      export function id<T>(v:Quote<T>):Quote<T>{return v;}
      export function seq<T>(v:Quote<T>):Quote<T>{return quote{(void 0,~{v})};}
      export function invoke<T>(v:Quote<T>):Quote<T>{return quote{(()=>~{v})()};}`,
  });
  const built = run.build();
  assert.equal(built.status, 0, built.stderr);
  const expanded = run.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  const after = declarations({ "main.ts": expanded.stdout, "model.ts": model });
  for (const name of names) {
    assert.equal(
      publishedVariableType(after, "main.d.ts", name),
      publishedVariableType(before, "main.d.ts", name),
    );
  }
  const valid =
    'import {sequenced,invoked,fromModule,alias,namedResult,type Named} from "./main.js";const result:Named=namedResult;const n:number=sequenced.count(1)+invoked.count(2,3)+fromModule.count(4)+alias.count(5)+result.count(6);';
  for (const api of [before, after]) {
    assert.deepEqual(consume(api, valid), []);
    assert.deepEqual(
      consume(api, 'import {fromModule} from "./main.js";fromModule.count();').map((d) => d.code),
      [2555],
    );
  }
  const app = run.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "2 2 1 2 2");
});

function onlyCallTo(source: ast.SourceFile, name: string): ast.CallExpression {
  const calls: ast.CallExpression[] = [];
  function visit(n: ast.Node) {
    if (ast.isCallExpression(n)) {
      let fn = n.expression;
      while (ast.isParenthesizedExpression(fn)) {
        fn = fn.expression;
      }
      if (ast.isIdentifier(fn) && fn.text === name) {
        calls.push(n);
      }
    }
    n.forEachChild(visit);
  }
  visit(source);
  assert.equal(calls.length, 1);
  return calls[0];
}

test("inferred object declarations keep native contextual callbacks and generic results", (t) => {
  const body = `
    export interface Result {get(value:Date):number;}
    const factory=<T>(read:(n:number)=>T):T=>read(42);
    const value:Result={get(d){return d.getTime()}};
    export const api=from(factory,value);console.log(api.get(new Date(42)));`;
  const run = buildFixture(t, {
    "main.ts": marked("from") + body,
    "ops.tmacro": `${meta}
      export function from<T>(create:Quote<<U>(read:(n:number)=>U)=>U>,value:Quote<T>):Quote<T>{return quote{~{create}(n=>(n.toFixed(),~{value}))};}`,
  });
  const reference = declarations({
    "main.ts": "declare function from<T>(create:<U>(read:(n:number)=>U)=>U,value:T):T;" + body,
  });
  const expanded = run.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  const after = declarations({ "main.ts": expanded.stdout }, ({ program, checker }) => {
    const source = requireSourceFile(program, absolute("main.ts"));
    const named = source.statements.find(ast.isInterfaceDeclaration);
    assert.ok(named);
    const factoryCall = onlyCallTo(source, "factory");
    const callback = factoryCall.arguments[0];
    assert.ok(ast.isArrowFunction(callback));
    assert.equal(
      checker.getTypeAtLocation(callback.parameters[0].name).id,
      checker.getNumberType().id,
    );
    const sig = checker.getResolvedSignature(factoryCall);
    assert.equal(checker.isUnknownSignature(sig), false);
    assert.equal(
      checker.getReturnTypeOfSignature(sig).id,
      checker.getTypeAtLocation(named.name).id,
      "the generated call itself must infer Result, not unknown hidden behind the outer assertion",
    );
  });
  assert.equal(
    publishedVariableType(after, "main.d.ts", "api"),
    publishedVariableType(reference, "main.d.ts", "api"),
  );
  for (const api of [reference, after]) {
    assert.deepEqual(
      consume(api, 'import {api} from "./main.js";api.get(42);').map((d) => d.code),
      [2345],
    );
  }
  const built = run.build();
  assert.equal(built.status, 0, built.stderr);
  const app = run.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "42");
});

// TypeScript uses the concrete return context to infer a return-only type
// parameter; a second generic identity call must not replace that context.
test("a result-only generic factory receives its genuine instantiated Set context", (t) => {
  const app = `const factory=<U>()=>new Set<U>();export const api=from<string>(factory);
    api.add("ok");console.log(api.size);`;
  const native = declarations({
    "main.ts": "function from<T>(make:<U>()=>Set<U>):Set<T>{return make();}" + app,
  });
  const checkClient = (api: Files) => {
    assert.deepEqual(consume(api, 'import {api} from "./main.js";api.add("ok");'), []);
    assert.deepEqual(
      consume(api, 'import {api} from "./main.js";api.add(42);').map((d) => d.code),
      [2345],
    );
  };
  checkClient(native);
  const run = buildFixture(t, {
    "main.ts": marked("from") + app,
    "ops.tmacro":
      meta +
      "export function from<T>(make:Quote<<U>()=>Set<U>>):Quote<Set<T>>{return quote{~{make}()};}",
  });
  const built = run.build();
  assert.equal(built.status, 0, built.stderr);
  const expanded = run.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  const after = declarations({ "main.ts": expanded.stdout }, ({ program, checker }) => {
    const source = requireSourceFile(program, absolute("main.ts"));
    const signature = checker.getResolvedSignature(onlyCallTo(source, "factory"));
    assert.equal(checker.isUnknownSignature(signature), false);
    assert.equal(
      checker.getTypeArgumentsForResolvedSignature(signature)[0]?.id,
      checker.getStringType().id,
      "the actual factory call, not an assertion around it, must infer string",
    );
  });
  assert.equal(
    publishedVariableType(after, "main.d.ts", "api"),
    publishedVariableType(native, "main.d.ts", "api"),
  );
  checkClient(after);
  const result = run.app();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "1");
});

test("a permissive native Set assertion is not a directional result proof", (t) => {
  const data = "const factory=():Set<string|number>=>new Set([42]);";
  const rejected = withNative(
    { "main.ts": data + "const api:Set<string>=factory();" },
    "main.ts",
    ({ program }) => diagnostics(program),
  );
  assert.deepEqual(
    rejected.map((d) => d.code),
    [2322],
  );
  declarations({ "main.ts": data + "export const api=factory() as Set<string>;" });
  const bad = buildFixture(t, {
    "main.ts": marked("from") + data + "export const api=from<string>(factory);",
    "ops.tmacro":
      meta +
      "export function from<T>(make:Quote<()=>Set<string|number>>):Quote<Set<T>>{return quote{~{make}()} as unknown as Quote<Set<T>>;}",
  }).build();
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stderr, /assignable|declared result|result.*contract/iu);
});

test("a return-only never result keeps the bottom type without pretending a value is never", (t) => {
  const app = `const factory=<U>():U=>{throw new Error("stopped");};
    export const stop=()=>from<never>(factory);
    try{stop();}catch(e){if(e instanceof Error)console.log(e.message);}`;
  const baseline = declarations({
    "main.ts": `function from<T>(make:<U>()=>U):T{return make();}${app}`,
  });
  const run = buildFixture(t, {
    "main.ts": marked("from") + app,
    "ops.tmacro": `${meta}export function from<T>(make:Quote<<U>()=>U>):Quote<T>{return quote{~{make}()};}`,
  });
  const built = run.build();
  assert.equal(built.status, 0, built.stderr);
  const expanded = run.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  const after = declarations({ "main.ts": expanded.stdout }, ({ program, checker }) => {
    const call = onlyCallTo(requireSourceFile(program, absolute("main.ts")), "factory");
    const signature = checker.getResolvedSignature(call);
    assert.equal(checker.isUnknownSignature(signature), false);
    assert.equal(
      checker.getTypeArgumentsForResolvedSignature(signature)[0]?.id,
      checker.getNeverType().id,
    );
  });
  const client = 'import {stop} from "./main.js"; const unreachable:never=stop();';
  for (const api of [baseline, after]) {
    assert.deepEqual(consume(api, client), []);
  }
  const ran = run.app();
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), "stopped");

  const bad = buildFixture(t, {
    "main.ts": marked("wrong") + "const value=()=>42;export const stop=()=>wrong(value);",
    "ops.tmacro": `${meta}export function wrong(make:Quote<()=>number>):Quote<never>{return quote{~{make}()} as unknown as Quote<never>;}`,
  }).build();
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(
    bad.stderr,
    /^mprog: main\.ts:2:42: wrong: ops\.tmacro:\d+:\d+:.*error TS(?:2345|2769):/u,
  );
  assert.match(bad.stderr, /type 'number' is not assignable to parameter of type 'never'/iu);
  assert.doesNotMatch(bad.stderr, /\.staged-project/u);
});

test("an unwrapped standalone call must not lose a context-only never instantiation", (t) => {
  const run = buildFixture(t, {
    "main.ts":
      marked("from") +
      `function factory<U>():U{throw new Error("stopped");}
      try{from<never>(factory);}catch(e){if(e instanceof Error)console.log(e.message);}`,
    "ops.tmacro": `${meta}export function from<T>(make:Quote<<U>()=>U>):Quote<T>{return quote{~{make}()};}`,
  });
  const expanded = run.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  declarations({ "main.ts": expanded.stdout }, ({ program, checker }) => {
    const call = onlyCallTo(requireSourceFile(program, absolute("main.ts")), "factory");
    assert.equal(
      checker.getReturnTypeOfSignature(checker.getResolvedSignature(call)).id,
      checker.getNeverType().id,
      "even a discarded call must keep its genuine result in the emitted program",
    );
  });
  const built = run.build();
  assert.equal(built.status, 0, built.stderr);
  const app = run.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "stopped");
});

test("a never IIFE that cannot start a statement keeps its native expression grouping", (t) => {
  const expression = 'function stop():never{throw new Error("stopped")}()';
  // It is valid native expression syntax, not a standalone function declaration.
  declarations({ "main.ts": `export function run(){return (${expression});}` });
  const run = buildFixture(t, {
    "main.ts":
      marked("halt") + "try{halt();}catch(e){if(e instanceof Error)console.log(e.message)}",
    "ops.tmacro": `${meta}export function halt():Quote<never>{return quote{${expression}};}`,
  });
  const built = run.build();
  assert.equal(built.status, 0, built.stderr);
  const app = run.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "stopped");
});

const richQuoteCases = [
  {
    label: "inline contextual type",
    prefix: "",
    actual: "{inner:number;read():number}",
    expression: "{inner:42,read(){return this.inner}}",
    portable: "{inner:number;read():number}",
  },
  {
    label: "private primitive alias shadowed by the caller",
    prefix: "type Host=number;",
    actual: "{inner:Host;read():number}",
    expression: "{inner:42,read(){return this.inner}}",
    portable: "{inner:number;read():number}",
  },
  {
    label: "a contextual callback absent from the public result",
    prefix: "",
    actual: "{inner:number;read():number;map(n:number):number}",
    expression: "{inner:42,read(){return this.inner},map(n){return n+1}}",
    portable: "{inner:number;read():number;map(n:number):number}",
  },
] as const;
const richPublic = "{read():number}";
const richBody = 'export const api=row();console.log(api.read(),Object.hasOwn(api,"inner"));';
function checkNarrowClient(api: Files) {
  assert.deepEqual(consume(api, 'import {api} from "./main.js";const n:number=api.read();'), []);
  assert.deepEqual(
    consume(api, 'import {api} from "./main.js";api.inner;').map((d) => d.code),
    [2339],
  );
}
for (const fixture of richQuoteCases) {
  test(`a pretyped rich quote keeps the receiver and public ABI: ${fixture.label}`, (t) => {
    const baseline = declarations({
      "main.ts": `function row():${richPublic}{${fixture.prefix}const q:${fixture.actual}=${fixture.expression};return q;}${richBody}`,
    });
    checkNarrowClient(baseline);
    function run(explicit: boolean) {
      const quote = explicit
        ? `((${fixture.expression}) satisfies ${fixture.portable})`
        : `(${fixture.expression})`;
      return buildFixture(t, {
        "main.ts": marked("row") + "type Host=string;" + richBody,
        "ops.tmacro": `${meta}${fixture.prefix}export function row():Quote<${richPublic}>{const q:Quote<${fixture.actual}>=quote{${quote}};return q;}`,
      });
    }
    // Control: authored, ordinary application-stage syntax can already give the
    // exact implementation context. This is not authorization to paste Host.
    for (const explicit of [true, false]) {
      const project = run(explicit);
      const built = project.build();
      assert.equal(built.status, 0, built.stderr);
      const expanded = project.expand();
      assert.equal(expanded.status, 0, expanded.stderr);
      checkNarrowClient(declarations({ "main.ts": expanded.stdout }));
      const app = project.app();
      assert.equal(app.status, 0, app.stderr);
      assert.equal(app.stdout.trim(), "42 true");
    }
  });
}

test("a pretyped contextual quote does not certify a wrong receiver member, result or stage binding", (t) => {
  const macro = (prefix: string, context: string, expr: string) =>
    `${meta}${prefix}export function row():Quote<${richPublic}>{const q:Quote<${context}>=quote{(${expr})};return q as unknown as Quote<${richPublic}>;}`;
  const bads = [
    [
      macro("", "{inner:number;read():number}", "{inner:42,read(){return this.missing}}"),
      /TS2339.*missing/u,
    ],
    [
      macro(
        "",
        "{inner:string;read():string}",
        '({inner:"wrong",read(){return this.inner}}) satisfies {inner:string;read():string}',
      ),
      /not assignable/iu,
    ],
    [
      macro(
        "type Host=number;",
        "{inner:Host;read():number}",
        "({inner:42,read(){return this.inner}}) satisfies {inner:Host;read():number}",
      ),
      /MP_STAGE.*Host/u,
    ],
  ] as const;
  for (const [definition, message] of bads) {
    const f = buildFixture(t, {
      "main.ts": marked("row") + "type Host=string;row();",
      "ops.tmacro": definition,
    });
    const built = f.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, message);
  }
});

test("an inaccessible host nominal context cannot adopt a same-spelled caller class", (t) => {
  const host = "class Host {private readonly brand=1;read(){return this.brand;}}";
  const definition = `${meta}${host}
    export function row():Quote<{read():number}>{
      const q:Quote<{inner:number;read():number;map(arg:Host):number}>=quote{
        ({inner:42,read(){return this.inner},map(arg){return arg.read()}})
      };
      return q;
    }`;
  // This is not a malformed quote or an authored cross-stage type name.
  // TypeScript really did supply Host to its method's contextual parameter.
  assert.doesNotThrow(() => checkMacroDefinition("ops.tmacro", definition));
  const run = buildFixture(t, {
    "main.ts": marked("row") + host.replace("brand=1", "brand=99") + "export const api=row();",
    "ops.tmacro": definition,
  });
  const built = run.build();
  assert.equal(built.status, 1, built.stdout);
  assert.match(
    built.stderr,
    /ops\.tmacro:3:72: Cannot express this quote's native construction type: declaration 'Host' is not nameable/u,
  );
  assert.doesNotMatch(built.stderr, /TS(?:2339|7006)|\.staged-project/u);
});

function withAuthorProject<T>(
  files: Files,
  inspect: (project: Pick<Project, "program" | "checker">, source: ast.SourceFile) => T,
) {
  const definitions = new Map(Object.entries(files).filter(([name]) => name.endsWith(".tmacro")));
  using host = openHostProject(hostSources(definitions), "ops.tmacro");
  assert.deepEqual(diagnostics(host.program), []);
  return inspect(host, requireSourceFile(host.program, host.root.path));
}
function callsIn<T>(source: ast.SourceFile, select: (call: ast.CallExpression) => T | undefined) {
  const matches: T[] = [];
  function visit(n: ast.Node) {
    const value = ast.isCallExpression(n) ? select(n) : undefined;
    if (value !== undefined) {
      matches.push(value);
    }
    n.forEachChild(visit);
  }
  visit(source);
  return matches;
}
test("the captured overload inside a contextual quote must keep its original native selection", (t) => {
  const signature = '{(x:"m"):"A";(x:string):"B"}';
  const C = "{read(x:string):string}";
  const I = '{read(x:string):"B"}';
  const P = '{read(x:"m"):string}';
  const E = "({read(x){return ~{pick}(x)}})";
  const caller = `function pick(x:"m"):"A";function pick(x:string):"B";
    function pick(x:string):"A"|"B"{return x==="m"?"A":"B"}
    export const api=row(pick);console.log(api.read("m"));`;
  function checkSelected(checker: Project["checker"], call: ast.CallExpression) {
    const sig = checker.getResolvedSignature(call);
    assert.equal(checker.isUnknownSignature(sig), false);
    assert.equal(checker.getParameterType(sig, 0).id, checker.getStringType().id);
    const result = checker.getReturnTypeOfSignature(sig);
    assert.ok(result.isStringLiteralType());
    assert.equal(result.value, "B");
  }
  for (const explicit of [true, false]) {
    const q = explicit ? `quote{((${E} as ${C}) as ${I})}` : `quote{${E}} satisfies Quote<${C}>`;
    const files = {
      "main.ts": marked("row") + caller,
      "ops.tmacro": `${meta}export function row(pick:Quote<${signature}>):Quote<${P}>{const q=${q};return q;}`,
    };
    withAuthorProject(files, ({ checker }, source) => {
      const calls = callsIn(source, (n) => {
        const sig = checker.getResolvedSignature(n);
        const decl = sig.declaration?.resolve();
        return decl && ast.isCallSignatureDeclaration(decl) ? n : undefined;
      });
      assert.equal(calls.length, 1);
      checkSelected(checker, calls[0]);
    });
    const project = buildFixture(t, files);
    const expanded = project.expand();
    assert.equal(expanded.status, 0, expanded.stderr);
    const emitted = declarations({ "main.ts": expanded.stdout }, ({ program, checker }) => {
      checkSelected(checker, onlyCallTo(requireSourceFile(program, absolute("main.ts")), "pick"));
    });
    assert.deepEqual(
      consume(emitted, 'import {api} from "./main.js";const s:string=api.read("m");'),
      [],
    );
    assert.deepEqual(
      consume(emitted, 'import {api} from "./main.js";api.read("q");').map((d) => d.code),
      [2345],
    );
    const built = project.build();
    assert.equal(built.status, 0, built.stderr);
    const app = project.app();
    assert.equal(app.status, 0, app.stderr);
    assert.equal(app.stdout.trim(), "A");
  }
});

const inspectQuote =
  'import {getTypeArg,type Quote} from "mprog.ts/meta";export function inspect<T>(x:Quote<T>):Quote<string>{return quote{~{getTypeArg<T>().kind}}}';
const inspectImport = 'import {inspect} from "./inspect.tmacro" with {type:"macro"};';
const optionalContext = "{inner?:number;read():string}";
const richInferred = "{inner:number;read():string;extra:number}";
const richInspect = "({inner:42,read(){return inspect(this.inner)},extra:99})";
function assertInspection(files: Files, optional: boolean) {
  withAuthorProject(files, ({ checker }, source) => {
    const selected = callsIn(source, (node) => {
      const sig = checker.getResolvedSignature(node);
      const decl = sig.declaration?.resolve();
      return decl && ast.isFunctionDeclaration(decl) && decl.name?.text === "inspect"
        ? sig
        : undefined;
    });
    assert.equal(selected.length, 1);
    const [arg] = checker.getTypeArgumentsForResolvedSignature(selected[0]);
    assert.ok(arg);
    if (!optional) {
      assert.equal(arg.id, checker.getNumberType().id);
      return;
    }
    assert.ok(arg.isUnionType());
    assert.deepEqual(
      arg
        .getTypes()
        .map((t) => t.id)
        .sort(),
      [checker.getNumberType().id, checker.getUndefinedType().id].sort(),
    );
  });
}
for (const [name, publicType, body, application, expected] of [
  [
    "required public method",
    "{inner:number;read():string}",
    "return q;",
    "console.log(api.read(),api.inner);",
    "union 42",
  ],
  [
    "outward inferred extra property in a nested splice",
    "string",
    'return quote{~{q}.read()+":"+~{q}.extra};',
    "console.log(api);",
    "union:99",
  ],
  [
    "disjoint public type",
    "{extra:number}",
    "return q;",
    'const read=Reflect.get(api,"read");console.log(read.call(api),api.extra);',
    "union 99",
  ],
] as const) {
  test(`residual macro keeps the original optional context: ${name}`, (t) => {
    for (const explicit of [true, false]) {
      const construction = explicit
        ? `quote{((${richInspect} as ${optionalContext}) as ${richInferred})}`
        : `quote{${richInspect}} satisfies Quote<${optionalContext}>`;
      const files = {
        "inspect.tmacro": inspectQuote,
        "ops.tmacro": `${meta}${inspectImport}export function row():Quote<${publicType}>{const q=${construction};${body}}`,
        "main.ts": marked("row") + `export const api=row();${application}`,
      };
      assertInspection(files, true);
      const run = buildFixture(t, files);
      const built = run.build();
      assert.equal(built.status, 0, built.stderr);
      const app = run.app();
      assert.equal(app.status, 0, app.stderr);
      assert.equal(app.stdout.trim(), expected);
      const expanded = run.expand();
      assert.equal(expanded.status, 0, expanded.stderr);
      const after = declarations({ "main.ts": expanded.stdout });
      if (publicType === "{extra:number}") {
        assert.deepEqual(
          consume(after, 'import {api} from "./main.js";const n:number=api.extra;'),
          [],
        );
        assert.deepEqual(
          consume(after, 'import {api} from "./main.js";api.read();').map((d) => d.code),
          [2339],
        );
      } else if (publicType === "{inner:number;read():string}") {
        assert.deepEqual(
          consume(
            after,
            'import {api} from "./main.js";const s:string=api.read();const n:number=api.inner;',
          ),
          [],
        );
        assert.deepEqual(
          consume(after, 'import {api} from "./main.js";api.extra;').map((d) => d.code),
          [2339],
        );
      } else {
        assert.deepEqual(consume(after, 'import {api} from "./main.js";const s:string=api;'), []);
      }
    }
  });
}

test("a C-only boundary loses the inferred extra property, and satisfies C rejects a legal fresh subtype", (t) => {
  for (const [expression, diagnostic] of [
    [`(${richInspect} as ${optionalContext})`, /TS2339.*extra/u],
    [`(${richInspect} satisfies ${optionalContext})`, /TS2353.*extra/u],
  ] as const) {
    const run = buildFixture(t, {
      "main.ts": marked("row") + "console.log(row());",
      "inspect.tmacro": inspectQuote,
      "ops.tmacro": `${meta}${inspectImport}export function row():Quote<string>{const q=quote{${expression}};return quote{~{q}.read()+":"+~{q}.extra};}`,
    });
    const built = run.build();
    assert.equal(built.status, 1, built.stdout);
    assert.match(built.stderr, diagnostic);
  }
});

for (const [label, signature, publicType, factory] of [
  ["unknown to string", "<T>()=>T", "string", "<T>():T=>42 as unknown as T"],
  ["Set<unknown> to Set<string>", "<T>()=>Set<T>", "Set<string>", "<T>()=>new Set<T>()"],
] as const) {
  test(`a builder cast cannot retroactively supply a missing construction context: ${label}`, (t) => {
    const files = {
      "main.ts": marked("row") + `const factory=${factory};export const api=row(factory);`,
      "ops.tmacro": `${meta}export function row(make:Quote<${signature}>):Quote<${publicType}>{const q=quote{~{make}()};return q as unknown as Quote<${publicType}>;}`,
    };
    withAuthorProject(files, ({ checker }, source) => {
      const helperCalls = callsIn(source, (n) => {
        const sig = checker.getResolvedSignature(n);
        const decl = sig.declaration?.resolve();
        return decl &&
          ast.isFunctionDeclaration(decl) &&
          decl.name?.text.startsWith("__tmacro_quote")
          ? n
          : undefined;
      });
      assert.equal(helperCalls.length, 1);
      const quoteCall = helperCalls[0];
      assert.equal(checker.getContextualType(quoteCall), undefined);
      const [payload] = checker.getTypeArgumentsForResolvedSignature(
        checker.getResolvedSignature(quoteCall),
      );
      assert.ok(payload);
      const unknown = checker.getUnknownType();
      if (publicType === "string") {
        assert.equal(payload.id, unknown.id);
      } else {
        assert.ok(payload.isTypeReference());
        assert.deepEqual(
          checker.getTypeArguments(payload).map((t) => t.id),
          [unknown.id],
        );
      }
    });
    const nativeBad = withNative(
      {
        "main.ts": `const factory=${factory};const captured=factory();const out:${publicType}=captured;`,
      },
      "main.ts",
      ({ program }) => diagnostics(program),
    );
    assert.deepEqual(
      nativeBad.map((d) => d.code),
      [2322],
    );
    const run = buildFixture(t, files);
    const built = run.build();
    assert.equal(
      built.status,
      1,
      "an unproved builder assertion must not let later public context change the constructed payload",
    );
  });
}

test("an excess method can have a different native receiver from its containing contextual target", (t) => {
  const C = "{inner?:number}";
  for (const explicit of [false, true]) {
    const construction = explicit
      ? `quote{((${richInspect} as ${C}) as ${richInferred})}`
      : `quote{${richInspect}} satisfies Quote<${C}>`;
    const files = {
      "inspect.tmacro": inspectQuote,
      "ops.tmacro": `${meta}${inspectImport}export function row():Quote<string>{const q=${construction};return quote{~{q}.read()};}`,
      "main.ts": marked("row") + "console.log(row());",
    };
    // The original contextual helper and a forced C assertion are NOT
    // interchangeable here, despite clean diagnostics and the same I shape.
    assertInspection(files, explicit);
    const run = buildFixture(t, files);
    const built = run.build();
    assert.equal(built.status, 0, built.stderr);
    const app = run.app();
    assert.equal(app.status, 0, app.stderr);
    assert.equal(app.stdout.trim(), explicit ? "union" : "number");
  }
});

test("a demanded no-context quote can keep unknown in a residual syntax argument without executing it", (t) => {
  const files = {
    "inspect.tmacro": inspectQuote,
    "ops.tmacro": `${meta}${inspectImport}export function row(make:Quote<<T>()=>T>):Quote<string>{const q=quote{~{make}()};return quote{inspect(~{q})};}`,
    "main.ts":
      marked("row") +
      'const factory=<T>():T=>{throw new Error("discarded syntax ran")};console.log(row(factory));',
  };
  const run = buildFixture(t, files);
  const built = run.build();
  assert.equal(built.status, 0, built.stderr);
  const app = run.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "unknown");
});
