import assert from "node:assert/strict";
import { basename } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ast from "typescript/ast";
import { SymbolFlags } from "typescript/sync";
import { createConfiguredMacroRegistry } from "../../src/configured-host.ts";
import { openConfiguredProject } from "../../src/configured-native.ts";
import { discoverApplication } from "../../src/configured-project.ts";
import { ambientRootBinding, ambientRootVerifier } from "../../src/context-ambient-root.ts";
import { requireSourceFile } from "../../src/native-project.ts";
import { verifyContextBindings } from "../../src/quote-context.ts";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';
const ambient = "export {};declare global{interface Packet{n:number}}";
const altered = ambient.replace("number", "string");
const app = 'import {row} from "./ops.tmacro" with {type:"macro"};export const result=row();';
const ops = `${meta}import {trip} from "./trip.tmacro" with {type:"macro"};
import type {} from "./types.mjs";
export function keep<T>(syntax:Quote<T>):Quote<T>{return syntax}
export function row():Quote<number>{const q:Quote<(p:Packet)=>number>=quote{p=>p.n};return quote{keep((~{q}({n:42})+trip()))}}`;

test("configured retained global root supports a saved original inline callback under a native authored call", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/types.d.mts", "src/a.mts", "src/b.mts"]));
  f.write("src/types.d.mts", ambient);
  f.write(
    "src/ops.tmacro",
    `${meta}
let saved:Quote<(p:Packet)=>number>|undefined;
export function store(fn:Quote<(p:Packet)=>number>):Quote<number>{saved=fn;return quote{0}}
export function replay():Quote<number>{if(!saved)throw Error("missing");const fn=saved;return quote{~{fn}({n:42})}}`,
  );
  f.write(
    "src/a.mts",
    'import {store} from "./ops.tmacro" with {type:"macro"};export const held=store(p=>p.n);',
  );
  f.write(
    "src/b.mts",
    'import {replay} from "./ops.tmacro" with {type:"macro"};export const result=replay();',
  );
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(pathToFileURL(f.path("out/b.mjs")).href)})).result)`,
      ),
    ).trim(),
    "42",
  );
});

test("configured authored global context rejects same-spelling shadows and dropped providers before residual effects or publication", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/types.d.mts", "src/main.mts"]));
  f.write("src/types.d.mts", ambient);
  f.write("src/main.mts", app);
  f.write("src/ops.tmacro", ops);
  f.write("src/trip.tmacro", meta + "export function trip():Quote<number>{return quote{0}}");
  ok(f.native("--noEmit"));
  ok(f.mprog("build", "-p", f.cfg));
  assert.equal(
    ok(
      f.node(
        "--input-type=module",
        "-e",
        `console.log((await import(${JSON.stringify(pathToFileURL(f.path("out/main.mjs")).href)})).result)`,
      ),
    ).trim(),
    "42",
  );
  const before = [tree(f.path("out")), tree(f.path(".mprog"))];
  const client = f.write(
    "client/use.mts",
    'import {result} from "../out/main.mjs"; const value:number=result;\n// @ts-expect-error The declared result is not a string.\nconst wrong:string=result;',
  );
  ok(
    f.node(
      fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json"))),
      "--ignoreConfig",
      "--strict",
      "--module",
      "nodenext",
      "--noEmit",
      client,
    ),
  );
  f.write(
    "src/trip.tmacro",
    meta + 'export function trip():Quote<number>{throw Error("RESIDUAL EXECUTED")}',
  );
  f.write("src/ops.tmacro", ops.replace("return syntax", 'throw Error("KEEP EXECUTED")'));
  f.write("src/main.mts", "interface Packet{n:number}\n" + app);
  ok(f.native("--noEmit"));
  const shadow = rejected(f.mprog("build", "-p", f.cfg), /native declaration bindings/u);
  assert.doesNotMatch(shadow, /RESIDUAL EXECUTED|KEEP EXECUTED/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);

  f.write("src/main.mts", app);
  f.write("src/decoy.d.mts", ambient);
  // The original source still reaches the checker through the macro-only
  // import. The same-spelled decoy does not preserve that ambient contributor.
  f.write("tsconfig.json", config(["src/decoy.d.mts", "src/main.mts"]));
  ok(f.native("--noEmit"));
  const removed = rejected(f.mprog("build", "-p", f.cfg), /ambient/u);
  assert.match(removed, /types\.d\.mts/u);
  assert.doesNotMatch(removed, /RESIDUAL EXECUTED|KEEP EXECUTED/u);
  assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], before);
});

for (const [label, definition, prior, changed, allowed] of [
  [
    "scalar String",
    "string",
    "interface String{chosen:number}",
    "interface String{chosen:string}",
    false,
  ],
  [
    "scalar Number",
    "number",
    "interface Number{chosen:number}",
    "interface Number{chosen:string}",
    false,
  ],
  [
    "keyof membership",
    "keyof string",
    "interface String{chosen:number}",
    "interface String{other:number}",
    false,
  ],
  [
    "conditional infer",
    "string extends {chosen:infer U}?U:never",
    "interface String{chosen:number}",
    "interface String{chosen:string}",
    false,
  ],
  [
    "tuple Array owner",
    "[number]",
    "interface Array<T>{chosen:number}",
    "interface Array<T>{chosen:string}",
    false,
  ],
  [
    "readonly tuple owner",
    "readonly [number]",
    "interface ReadonlyArray<T>{chosen:number}",
    "interface ReadonlyArray<T>{chosen:string}",
    false,
  ],
  ["whole globalThis", "typeof globalThis", "var chosen:number", "var chosen:string", false],
  [
    "unrelated augmentation",
    "{n:number}",
    "interface String{chosen:number}",
    "interface String{chosen:string}",
    true,
  ],
] as const) {
  test(`retained global type's native demand detects ${label} only when observed`, (t) => {
    const f = diskProject(t);
    const root = f.write("src/types.d.mts", `export {};declare global{type Packet=${definition}}`);
    const augmentation = f.write("src/augment.d.mts", `export {};declare global{${prior}}`);
    const main = f.write("src/main.mts", "export {};let probe!:Packet;void probe;");
    f.write("tsconfig.json", config(["src/types.d.mts", "src/augment.d.mts", "src/main.mts"]));
    using session = openConfiguredProject(f.cfg, []);
    const { sources } = discoverApplication(session);
    const name = (p: typeof session.base) => {
      const sf = p.program.getSourceFile(main);
      assert.ok(sf);
      const use = sf.statements.find(ast.isVariableStatement)?.declarationList.declarations[0].type;
      assert.ok(use && ast.isTypeReferenceNode(use) && ast.isIdentifier(use.typeName));
      return use.typeName;
    };
    assert.deepEqual(session.base.program.getSemanticDiagnostics(), []);
    const evidence = ambientRootBinding(session.base, name(session.base));
    assert.ok(evidence);
    assert.equal(evidence.file, requireSourceFile(session.base.program, root).fileName);
    for (const [body, expected] of [
      [prior, true],
      [changed, allowed],
    ] as const) {
      using snap = session.open(
        [[augmentation, `export {};declare global{${body}}`]],
        "application",
      );
      const peer = session.select(snap);
      assert.deepEqual(peer.program.getSemanticDiagnostics(), []);
      // The actual retained root, symbol spelling and declaration range did
      // not change. Thus a root-only or explicit-family-only proof is unsafe.
      assert.deepEqual(ambientRootBinding(peer, name(peer)), evidence);
      assert.equal(
        ambientRootVerifier({ author: session.base, retained: sources }, peer)(
          name(peer),
          evidence,
        ),
        expected,
      );
    }
  });
}

test("a same-target import alias and non-singleton global cannot grant ambient root authority", (t) => {
  const f = diskProject(t);
  f.write("src/types.d.mts", ambient + "export type Shared=Packet;");
  const main = f.write("src/main.mts", "export {};let probe!:Packet;void probe;");
  f.write("tsconfig.json", config(["src/types.d.mts", "src/main.mts"]));
  using session = openConfiguredProject(f.cfg, []);
  const name = (p: typeof session.base) => {
    const node = p.program.getSourceFile(main)?.statements.find(ast.isVariableStatement)
      ?.declarationList.declarations[0].type;
    assert.ok(node && ast.isTypeReferenceNode(node) && ast.isIdentifier(node.typeName));
    return node.typeName;
  };
  assert.ok(ambientRootBinding(session.base, name(session.base)));
  using aliased = session.open([
    [main, 'import type {Shared as Packet} from "./types.mjs";let probe!:Packet;void probe;'],
  ]);
  const peer = session.select(aliased);
  assert.deepEqual(peer.program.getSemanticDiagnostics(), []);
  assert.equal(ambientRootBinding(peer, name(peer)), undefined);

  f.write("src/merged.d.mts", ambient);
  f.write("tsconfig.json", config(["src/types.d.mts", "src/merged.d.mts", "src/main.mts"]));
  using merged = openConfiguredProject(f.cfg, []);
  assert.deepEqual(merged.base.program.getSemanticDiagnostics(), []);
  assert.equal(ambientRootBinding(merged.base, name(merged.base)), undefined);
});

test("the native family demand keeps its actual retained ordinary dependency and cannot use a missing or changed source", (t) => {
  const f = diskProject(t);
  const root = f.write(
    "src/types.d.mts",
    'import type {Payload} from "./payload.mjs";export {};declare global{interface Packet{body:Payload}}',
  );
  const dependency = f.write("src/payload.d.mts", "export interface Payload{n:number}");
  const main = f.write("src/main.mts", "export {};let probe!:Packet;void probe;");
  f.write("tsconfig.json", config(["src/types.d.mts", "src/main.mts"]));
  using session = openConfiguredProject(f.cfg, []);
  const { sources } = discoverApplication(session);
  const nativeRoot = requireSourceFile(session.base.program, root).fileName;
  const nativeDependency = requireSourceFile(session.base.program, dependency).fileName;
  assert.ok(sources.has(nativeRoot) && sources.has(nativeDependency));
  const name = (p: typeof session.base) => {
    const node = p.program.getSourceFile(main)?.statements.find(ast.isVariableStatement)
      ?.declarationList.declarations[0].type;
    assert.ok(node && ast.isTypeReferenceNode(node) && ast.isIdentifier(node.typeName));
    return node.typeName;
  };
  const original = session.base;
  assert.deepEqual(original.program.getSemanticDiagnostics(), []);
  const binding = ambientRootBinding(original, name(original));
  assert.ok(binding);
  for (const absent of [nativeRoot, nativeDependency]) {
    const retained = new Map(sources);
    retained.delete(absent);
    assert.equal(
      ambientRootVerifier({ author: original, retained }, original)(name(original), binding),
      false,
    );
  }
  assert.equal(
    ambientRootVerifier({ author: original, retained: sources }, original)(name(original), binding),
    true,
  );
  using changed = session.open([[dependency, "export interface Payload{n:string}"]], "application");
  const peer = session.select(changed);
  assert.deepEqual(peer.program.getSemanticDiagnostics(), []);
  assert.deepEqual(ambientRootBinding(peer, name(peer)), binding);
  assert.equal(
    ambientRootVerifier({ author: original, retained: sources }, peer)(name(peer), binding),
    false,
  );
});

test("two genuine retained package declarations cannot authorize a different native selected owner", (t) => {
  const f = diskProject(t);
  const root = f.write(
    "src/types.d.mts",
    'import type {Payload} from "both";export {};declare global{interface Packet{body:Payload}}',
  );
  const payload = "export interface Payload{n:number}";
  f.write("node_modules/both/a.d.mts", payload);
  f.write("node_modules/both/b.d.mts", payload);
  const manifest = (chosen: string) => ({
    name: "both",
    version: "1.0.0",
    type: "module",
    exports: { ".": chosen, "./a": "./a.d.mts", "./b": "./b.d.mts" },
  });
  f.write("node_modules/both/package.json", manifest("./a.d.mts"));
  const main = f.write(
    "src/main.mts",
    'import type {Payload as A} from "both/a";import type {Payload as B} from "both/b";export type Kept=[A,B];let probe!:Packet;void probe;',
  );
  f.write("tsconfig.json", config(["src/types.d.mts", "src/main.mts"]));
  using session = openConfiguredProject(f.cfg, []);
  const original = session.base;
  const { sources } = discoverApplication(session);
  const name = (p: typeof original) => {
    const node = requireSourceFile(p.program, main).statements.find(ast.isVariableStatement)
      ?.declarationList.declarations[0].type;
    assert.ok(node && ast.isTypeReferenceNode(node) && ast.isIdentifier(node.typeName));
    return node.typeName;
  };
  // A package resolution can select a different physical path spelling on
  // Windows. Identify both owners from the actual native imported aliases,
  // not from the Node path that wrote the fixture.
  const owner = (p: typeof original, importer: string, specifier: string) => {
    const imp = requireSourceFile(p.program, importer).statements.find(
      (s): s is ast.ImportDeclaration =>
        ast.isImportDeclaration(s) &&
        ast.isStringLiteral(s.moduleSpecifier) &&
        s.moduleSpecifier.text === specifier,
    );
    const named = imp?.importClause?.namedBindings;
    assert.ok(named && ast.isNamedImports(named) && named.elements.length === 1);
    const symbol = p.checker.getSymbolAtLocation(named.elements[0].name);
    assert.ok(symbol && symbol.flags & SymbolFlags.Alias);
    const declarations = p.checker.getAliasedSymbol(symbol).declarations;
    assert.equal(declarations.length, 1);
    const declaration = declarations[0].resolve();
    assert.ok(declaration && ast.isInterfaceDeclaration(declaration));
    assert.equal(declaration.name.text, "Payload");
    const file = declaration.getSourceFile();
    assert.equal(requireSourceFile(p.program, file.fileName), file);
    assert.ok(p.program.getSourceFileMetadata(file.fileName));
    return file.fileName;
  };
  assert.deepEqual(original.program.getSemanticDiagnostics(), []);
  const nativeA = owner(original, main, "both/a");
  const nativeB = owner(original, main, "both/b");
  assert.notEqual(nativeA, nativeB);
  assert.equal(basename(nativeA), "a.d.mts");
  assert.equal(basename(nativeB), "b.d.mts");
  assert.equal(sources.get(nativeA), payload);
  assert.equal(sources.get(nativeB), payload);
  assert.equal(owner(original, root, "both"), nativeA);
  const binding = ambientRootBinding(original, name(original));
  assert.ok(binding);
  assert.equal(
    ambientRootVerifier({ author: original, retained: sources }, original)(name(original), binding),
    true,
  );
  // Both actual dependency files stay retained, byte-identical and have
  // matching native metadata. Only the native selected edge changes.
  f.write("node_modules/both/package.json", manifest("./b.d.mts"));
  using changed = openConfiguredProject(f.cfg, []);
  const peer = changed.base;
  assert.deepEqual(peer.program.getSemanticDiagnostics(), []);
  const selectedA = owner(peer, main, "both/a");
  const selectedB = owner(peer, main, "both/b");
  assert.equal(selectedA, nativeA);
  assert.equal(selectedB, nativeB);
  assert.equal(owner(peer, root, "both"), selectedB);
  assert.notEqual(owner(peer, root, "both"), owner(original, root, "both"));
  assert.deepEqual(ambientRootBinding(peer, name(peer)), binding);
  for (const path of [nativeA, nativeB]) {
    assert.equal(
      requireSourceFile(original.program, path).originalText,
      requireSourceFile(peer.program, path).originalText,
    );
    assert.deepEqual(
      original.program.getSourceFileMetadata(path),
      peer.program.getSourceFileMetadata(path),
    );
  }
  assert.equal(
    ambientRootVerifier({ author: original, retained: sources }, peer)(name(peer), binding),
    false,
  );
});

test("a retained ordinary source's selected type declaration retains its implicit conditional supplier", (t) => {
  const f = diskProject(t);
  f.write(
    "src/types.d.mts",
    'import type {Payload} from "./payload.mjs";export {};declare global{interface Packet{body:Payload}}',
  );
  const payload = f.write(
    "src/payload.mts",
    "export interface Payload{s:string extends {chosen:infer U}?U:never}",
  );
  const augmentation = f.write(
    "src/augment.d.mts",
    "export {};declare global{interface String{chosen:number}}",
  );
  const main = f.write("src/main.mts", "export {};let probe!:Packet;void probe;");
  f.write("tsconfig.json", config(["src/types.d.mts", "src/augment.d.mts", "src/main.mts"]));
  using session = openConfiguredProject(f.cfg, []);
  const original = session.base;
  const { sources } = discoverApplication(session);
  const nativePayload = requireSourceFile(original.program, payload).fileName;
  assert.ok(sources.has(nativePayload));
  const type = (p: typeof original) => {
    const node = requireSourceFile(p.program, main).statements.find(ast.isVariableStatement)
      ?.declarationList.declarations[0].type;
    assert.ok(node && ast.isTypeReferenceNode(node) && ast.isIdentifier(node.typeName));
    const body = p.checker.getTypeOfPropertyOfType(p.checker.getTypeFromTypeNode(node), "body");
    const member = body && p.checker.getTypeOfPropertyOfType(body, "s");
    assert.ok(member);
    return { name: node.typeName, member };
  };
  assert.deepEqual(original.program.getSemanticDiagnostics(), []);
  const prior = type(original);
  assert.equal(prior.member.id, original.checker.getNumberType().id);
  const binding = ambientRootBinding(original, prior.name);
  assert.ok(binding);
  using changed = session.open(
    [[augmentation, "export {};declare global{interface String{chosen:string}}"]],
    "application",
  );
  const peer = session.select(changed);
  assert.deepEqual(peer.program.getSemanticDiagnostics(), []);
  assert.equal(requireSourceFile(peer.program, payload).originalText, sources.get(nativePayload));
  const actual = type(peer);
  assert.equal(actual.member.id, peer.checker.getStringType().id);
  assert.deepEqual(ambientRootBinding(peer, actual.name), binding);
  assert.equal(
    ambientRootVerifier({ author: original, retained: sources }, original)(prior.name, binding),
    true,
  );
  assert.equal(
    ambientRootVerifier({ author: original, retained: sources }, peer)(actual.name, binding),
    false,
  );
});

test("context ownership does not broaden to ordinary executable value declarations", (t) => {
  const f = diskProject(t);
  f.write(
    "src/types.d.mts",
    'import type {value} from "./payload.mjs";export {};declare global{type Packet=typeof value}',
  );
  f.write("src/payload.mts", "export const value={n:42}");
  const main = f.write("src/main.mts", "export {};let probe!:Packet;void probe;");
  f.write("tsconfig.json", config(["src/types.d.mts", "src/main.mts"]));
  using session = openConfiguredProject(f.cfg, []);
  const { sources } = discoverApplication(session);
  const p = session.base;
  assert.deepEqual(p.program.getSemanticDiagnostics(), []);
  const node = requireSourceFile(p.program, main).statements.find(ast.isVariableStatement)
    ?.declarationList.declarations[0].type;
  assert.ok(node && ast.isTypeReferenceNode(node) && ast.isIdentifier(node.typeName));
  const binding = ambientRootBinding(p, node.typeName);
  assert.ok(binding);
  assert.equal(
    ambientRootVerifier({ author: p, retained: sources }, p)(node.typeName, binding),
    false,
  );
});

test("the genuine configured peer rejects changed bytes at the same ambient declaration path and range", (t) => {
  const f = diskProject(t);
  const root = f.write("src/types.d.mts", ambient);
  const key = f.write(
    "src/ops.tmacro",
    meta + "export function row():Quote<(p:Packet)=>unknown>{return quote{p=>p.n}}",
  );
  const main = f.write("src/main.mts", app);
  f.write("tsconfig.json", config(["src/types.d.mts", "src/main.mts"]));
  ok(f.native("--noEmit"));
  using session = openConfiguredProject(f.cfg, [], "author-peers");
  const { definitions, sources } = discoverApplication(session);
  using registry = createConfiguredMacroRegistry(session, definitions);
  const result = registry
    .prepare(requireSourceFile(session.base.program, key).fileName)
    .invokeAnnotated(
      "row",
      [],
      {},
      {
        file: requireSourceFile(session.base.program, main).fileName,
        offset: 0,
        reservedNames: new Set(),
      },
    );
  const witness = result.contexts?.[0]?.meta.C;
  assert.ok(witness && witness.bindings.length > 0 && witness.text.includes("Packet"));
  assert.equal(ambient.length, altered.length);
  const proof = `export {};let probe!: ${witness.text};void probe;`;
  for (const [text, expected] of [
    [ambient, true],
    [altered, false],
  ] as const) {
    using snap = session.open(
      [
        [root, text],
        [main, proof],
      ],
      "application",
    );
    const p = session.select(snap);
    assert.deepEqual(p.program.getSemanticDiagnostics(), []);
    const file = p.program.getSourceFile(main);
    assert.ok(file);
    const probe = file.statements.find(ast.isVariableStatement)?.declarationList.declarations[0]
      .type;
    assert.ok(probe);
    assert.equal(
      verifyContextBindings(p.checker, p.program, probe, witness.bindings, new Map(), {
        ambientRoot: ambientRootVerifier({ author: session.base, retained: sources }, p),
      }),
      expected,
    );
  }
});
