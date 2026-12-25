import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import * as ast from "typescript/ast";
import { API, ModuleKind, ModuleResolutionKind } from "typescript/sync";
import { hostSources, openHostProject } from "../../src/host-project.ts";
import { firstProject, requireSourceFile } from "../../src/native-project.ts";
import { createProjectFileSystem } from "../../src/project-filesystem.ts";
import { buildFixture } from "../support/build-fixture.ts";

const meta = 'import {type Quote} from "mprog.ts/meta";';
const inspect = 'import {inspect} from "./inspect.tmacro" with {type:"macro"};';
const main = 'import {row} from "./ops.tmacro" with {type:"macro"};console.log(row());';
const report =
  'import {getTypeArg,type Quote} from "mprog.ts/meta";export function inspect<T>(x:Quote<T>):Quote<string>{return quote{~{getTypeArg<T>().kind}}}';

test("a literal quote retains its regular inferred string at a later residual selection", (t) => {
  const files = {
    "main.ts": main,
    "inspect.tmacro":
      'import {getTypeArg,type Quote} from "mprog.ts/meta";export function inspect<T extends string>(x:Quote<T>):Quote<string>{const t=getTypeArg<T>();if(t.kind!=="string")throw new Error("WRONG CONTEXT BEFORE RESIDUAL");return quote{~{t.kind}}}',
    "ops.tmacro": `${meta}${inspect}export function row():Quote<string>{const q=quote{"m"};return quote{inspect(~{q})};}`,
  };
  {
    using project = openHostProject(
      hostSources(new Map(Object.entries(files).filter(([name]) => name.endsWith(".tmacro")))),
      "ops.tmacro",
    );
    const { program, checker } = project;
    assert.deepEqual(program.getSemanticDiagnostics(), []);
    const selected: number[] = [];
    function visit(n: ast.Node) {
      if (ast.isCallExpression(n)) {
        const signature = checker.getResolvedSignature(n);
        const declaration = signature.declaration?.resolve();
        if (
          declaration &&
          ast.isFunctionDeclaration(declaration) &&
          declaration.name?.text === "inspect"
        ) {
          selected.push(checker.getTypeArgumentsForResolvedSignature(signature)[0].id);
        }
      }
      n.forEachChild(visit);
    }
    visit(requireSourceFile(program, project.root.path));
    assert.deepEqual(selected, [checker.getStringType().id]);
  }
  const fixture = buildFixture(t, files);
  const build = fixture.build();
  assert.equal(build.status, 0, build.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "string");
});

test("context-only generic child fragments retain their individual instantiations when spliced in reverse", (t) => {
  const fixture = buildFixture(t, {
    "main.ts": main,
    "inspect.tmacro": report,
    "child.tmacro": `${meta}${inspect}export function make<T>():Quote<{read(x:T):string}>{return quote{({read(x){return inspect(x)}})};}`,
    "ops.tmacro": `${meta}import {make} from "./child.tmacro" with {type:"macro"};export function row():Quote<string>{const a=make<string>();const b=make<number>();return quote{~{b}.read(42)+":"+~{a}.read("a")};}`,
  });
  const build = fixture.build();
  assert.equal(build.status, 0, build.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "number:string");
});

test("an inaccessible construction context rejects before an enclosed residual builder runs", (t) => {
  const fixture = buildFixture(t, {
    "main.ts": 'import {row} from "./ops.tmacro" with {type:"macro"};console.log(row().extra);',
    "trip.tmacro": `${meta}export function trip():Quote<number>{throw new Error("RESIDUAL EXECUTED");}`,
    "ops.tmacro": `${meta}import {trip} from "./trip.tmacro" with {type:"macro"};class Hidden{private brand=0;}export function row():Quote<{extra:number}>{const q=quote{({extra:42,read(x){return trip()}})} satisfies Quote<{read(x:Hidden):number}>;return q;}`,
  });
  const build = fixture.build();
  assert.equal(build.status, 1, build.stdout);
  assert.match(build.stderr, /context|construction/u);
  assert.doesNotMatch(build.stderr, /RESIDUAL EXECUTED/u);
});

test("an incompatible declared public result rejects before an enclosed residual builder runs", (t) => {
  const fixture = buildFixture(t, {
    "main.ts": main,
    "trip.tmacro": `${meta}export function trip():Quote<number>{throw new Error("RESIDUAL EXECUTED");}`,
    "ops.tmacro": `${meta}import {trip} from "./trip.tmacro" with {type:"macro"};export function row():Quote<{extra:string}>{const q:Quote<{extra:number;read():number}>=quote{({extra:42,read(){return trip()}})};return q as unknown as Quote<{extra:string}>;}`,
  });
  const build = fixture.build();
  assert.equal(build.status, 1, build.stdout);
  assert.match(build.stderr, /not assignable|construction context/u);
  assert.doesNotMatch(build.stderr, /RESIDUAL EXECUTED/u);
});

test("a surviving syntax argument retains independent context witnesses through two later copies", (t) => {
  const fixture = buildFixture(t, {
    "main.ts":
      'import {row} from "./ops.tmacro" with {type:"macro"};console.log(JSON.stringify(row()));',
    "pair.tmacro": `${meta}export function pair(x:Quote<number>):Quote<number[]>{return quote{[~{x},~{x}]};}`,
    "ops.tmacro": `${meta}import {pair} from "./pair.tmacro" with {type:"macro"};export function row():Quote<number[]>{const q=quote{40+2};return quote{pair(~{q})};}`,
  });
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.deepEqual(JSON.parse(app.stdout), [42, 42]);
});

test("a retained-only incompatible public result rejects before its captured residual executes", (t) => {
  const fixture = buildFixture(t, {
    "main.ts": main,
    "trip.tmacro": `${meta}export function trip():Quote<number>{throw new Error("RESIDUAL EXECUTED");}`,
    "identity.tmacro": `${meta}export function identity(x:Quote<number>):Quote<string>{return x as unknown as Quote<string>;}`,
    "ops.tmacro": `${meta}import {trip} from "./trip.tmacro" with {type:"macro"};import {identity} from "./identity.tmacro" with {type:"macro"};export function row():Quote<string>{const q=quote{trip()};return quote{identity(~{q})};}`,
  });
  const build = fixture.build();
  assert.equal(build.status, 1, build.stdout);
  assert.match(build.stderr, /not assignable|construction context/u);
  assert.doesNotMatch(build.stderr, /RESIDUAL EXECUTED/u);
});

test("a root-only unnameable class retains its genuine native public constructor", (t) => {
  const fixture = buildFixture(t, {
    "main.ts":
      'import {row} from "./ops.tmacro" with {type:"macro"};const K=row();console.log(new K().n);',
    "ops.tmacro": `${meta}export function row():Quote<new()=>{n:number}>{return quote{(class{n=42})};}`,
  });
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "42");

  // An absent authentic I is not authorization to substitute C at a nested
  // splice; this unsupported context is a Stage C hold, not a public promise.
  const nested = buildFixture(t, {
    "main.ts": main,
    "ops.tmacro": `${meta}export function row():Quote<number>{const q:Quote<new()=>{n:number}>=quote{(class{n=42})};return quote{new (~{q})().n};}`,
  }).build();
  assert.equal(nested.status, 1, nested.stdout);
  assert.match(nested.stderr, /unnameable native class.*original returned quote/u);
});

for (const [label, expression] of [
  ["generated class field", "new(class{n=~{flag?11:22};read(){return inspect(this.n)}})().read()"],
  ["generated local variable", "(()=>{const n=~{flag?11:22};return inspect(n)})()"],
] as const) {
  test(`a typed data splice retains its native union before reflection: ${label}`, (t) => {
    const files = {
      "main.ts":
        'import {row} from "./ops.tmacro" with {type:"macro"};console.log(row(true),row(false));',
      "inspect.tmacro": report,
      "ops.tmacro": `${meta}${inspect}export function row(flag:boolean):Quote<string>{return quote{${expression}};}`,
    };
    {
      using project = openHostProject(
        hostSources(new Map(Object.entries(files).filter(([name]) => name.endsWith(".tmacro")))),
        "ops.tmacro",
      );
      const { program, checker } = project;
      assert.deepEqual(program.getSemanticDiagnostics(), []);
      const selected: (number | string | bigint | boolean)[] = [];
      function visit(node: ast.Node) {
        if (ast.isCallExpression(node)) {
          const sig = checker.getResolvedSignature(node);
          const decl = sig.declaration?.resolve();
          if (decl && ast.isFunctionDeclaration(decl) && decl.name?.text === "inspect") {
            const [arg] = checker.getTypeArgumentsForResolvedSignature(sig);
            assert.ok(arg.isUnionType());
            for (const member of arg.getTypes()) {
              assert.ok(member.isNumberLiteralType());
              selected.push(member.value);
            }
          }
        }
        node.forEachChild(visit);
      }
      visit(requireSourceFile(program, project.root.path));
      assert.deepEqual(selected.sort(), [11, 22]);
    }
    const fixture = buildFixture(t, files);
    const build = fixture.build();
    assert.equal(build.status, 0, build.stderr);
    const app = fixture.app();
    assert.equal(app.status, 0, app.stderr);
    assert.equal(app.stdout.trim(), "union union");
  });
}

test("a regular native literal data splice keeps the actual overload of a mutable local", (t) => {
  const files = {
    "main.ts":
      'import {row} from "./ops.tmacro" with {type:"macro"};function pick(x:11):"exact";function pick(x:number):"broad";function pick(x:number):"exact"|"broad"{return x===11?"exact":"broad";}console.log(row(pick));',
    "ops.tmacro": `${meta}export function row(pick:Quote<{(n:11):"exact";(n:number):"broad"}>):Quote<string>{const n:11=11;return quote{(()=>{let typed=~{n};return ~{pick}(typed)})()};}`,
  };
  {
    using project = openHostProject(
      hostSources(new Map([["ops.tmacro", files["ops.tmacro"]]])),
      "ops.tmacro",
    );
    assert.deepEqual(project.program.getSemanticDiagnostics(), []);
    const selected: string[] = [];
    function visit(node: ast.Node) {
      if (ast.isCallExpression(node)) {
        const sig = project.checker.getResolvedSignature(node);
        const decl = sig.declaration?.resolve();
        if (decl && ast.isCallSignatureDeclaration(decl)) {
          const result = project.checker.getReturnTypeOfSignature(sig);
          assert.ok(result.isStringLiteralType());
          selected.push(result.value);
        }
      }
      node.forEachChild(visit);
    }
    visit(requireSourceFile(project.program, project.root.path));
    assert.deepEqual(selected, ["exact"]);
  }
  const fixture = buildFixture(t, files);
  const build = fixture.build();
  assert.equal(build.status, 0, build.stderr);
  const expanded = fixture.expand();
  assert.equal(expanded.status, 0, expanded.stderr);
  {
    const path = join(fixture.root, "actual.ts");
    using api = new API();
    using snapshot = api.createSnapshot({
      fileSystem: createProjectFileSystem([[path, expanded.stdout]]),
      createPrograms: [
        {
          rootFiles: [path],
          compilerOptions: {
            strict: true,
            target: ast.ScriptTarget.ES2022,
            module: ModuleKind.ESNext,
            moduleResolution: ModuleResolutionKind.Bundler,
            types: [],
          },
        },
      ],
    });
    const { program, checker } = firstProject(snapshot);
    assert.deepEqual(program.getSemanticDiagnostics(), []);
    const selected: string[] = [];
    function visit(node: ast.Node) {
      if (ast.isCallExpression(node)) {
        const sig = checker.getResolvedSignature(node);
        const decl = sig.declaration?.resolve();
        if (decl && ast.isFunctionDeclaration(decl) && decl.name?.text === "pick") {
          const result = checker.getReturnTypeOfSignature(sig);
          assert.ok(result.isStringLiteralType());
          selected.push(result.value);
        }
      }
      node.forEachChild(visit);
    }
    visit(requireSourceFile(program, path));
    assert.deepEqual(selected, ["exact"]);
  }
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "exact");
});

test("a regular data splice is not a fresh literal in a subsequent mutable copy", (t) => {
  const files = {
    "main.ts": main,
    "inspect.tmacro": report,
    "ops.tmacro": `${meta}${inspect}export function row():Quote<string>{const n:11=11;return quote{(()=>{const x=~{n};let y=x;return inspect(y)})()};}`,
  };
  {
    using project = openHostProject(
      hostSources(new Map(Object.entries(files).filter(([name]) => name.endsWith(".tmacro")))),
      "ops.tmacro",
    );
    assert.deepEqual(project.program.getSemanticDiagnostics(), []);
    const selected: number[] = [];
    function visit(node: ast.Node) {
      if (ast.isCallExpression(node)) {
        const sig = project.checker.getResolvedSignature(node);
        const decl = sig.declaration?.resolve();
        if (decl && ast.isFunctionDeclaration(decl) && decl.name?.text === "inspect") {
          const [arg] = project.checker.getTypeArgumentsForResolvedSignature(sig);
          assert.ok(arg.isNumberLiteralType());
          selected.push(arg.value);
        }
      }
      node.forEachChild(visit);
    }
    visit(requireSourceFile(project.program, project.root.path));
    assert.deepEqual(selected, [11]);
  }
  const fixture = buildFixture(t, files);
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "literal");
});

test("caller proof names reserve actual decoded native identifiers", (t) => {
  const fixture = buildFixture(t, {
    "main.ts": String.raw`import {row} from "./ops.tmacro" with {type:"macro"};
      const $mprog$\u0063ontextPeer1=7;console.log($mprog$\u0063ontextPeer1,row());`,
    "ops.tmacro": `${meta}export function row():Quote<number>{return quote{42};}`,
  });
  const built = fixture.build();
  assert.equal(built.status, 0, built.stderr);
  const app = fixture.app();
  assert.equal(app.status, 0, app.stderr);
  assert.equal(app.stdout.trim(), "7 42");
});
