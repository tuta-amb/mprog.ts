import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as ast from "typescript/ast";
import { type Checker, NodeBuilderFlags, type Type } from "typescript/sync";
import { retainsOrdinaryPeerInputs } from "../../src/configured-author-peer.ts";
import { dependencies } from "../../src/configured-condition-owner.ts";
import { openConfiguredProject } from "../../src/configured-native.ts";
import { nativeInputSpelling } from "../../src/project-ownership.ts";
import { config, diskProject, ok, rejected, tree } from "../support/configured-project.ts";

const meta = 'import type {Quote} from "mprog.ts/meta";';

function packetOwner(checker: Checker, array: Type) {
  assert.ok(array.isTypeReference() && checker.isArrayType(array));
  const [element] = checker.getTypeArguments(array);
  assert.ok(element);
  const value = checker.getTypeOfPropertyOfType(element, "v");
  const declarations = value?.getSymbol()?.declarations;
  assert.equal(declarations?.length, 1);
  const declaration = declarations?.[0].resolve();
  assert.ok(declaration && ast.isClassDeclaration(declaration));
  return declaration.getSourceFile();
}

for (const mode of ["require", "import"] as const) {
  test(`configured private array proof cannot select a new conditional native owner (${mode})`, (t) => {
    const f = diskProject(t);
    const marker = f.path("mk-ran");
    const source = 'import {mk} from "dep";';
    const entry = f.write("src/main.mts", source + "const ar=[{v:mk()}];");
    f.write("tsconfig.json", config(["src/main.mts"]));
    const cjs = mode === "require";
    f.write("node_modules/dep/package.json", {
      name: "dep",
      type: cjs ? "commonjs" : "module",
      exports: {
        types: cjs ? "./index.d.cts" : "./index.d.mts",
        default: cjs ? "./index.cjs" : "./index.mjs",
      },
    });
    f.write(
      `node_modules/dep/index.d.${cjs ? "cts" : "mts"}`,
      'export declare function mk():import("edition").Packet;',
    );
    f.write(
      cjs ? "node_modules/dep/index.cjs" : "node_modules/dep/index.mjs",
      cjs
        ? `const {Packet}=require("edition");const {writeFileSync}=require("node:fs");exports.mk=()=>{writeFileSync(${JSON.stringify(marker)},"ran");return new Packet()}`
        : `import {Packet} from "edition";import {writeFileSync} from "node:fs";export function mk(){writeFileSync(${JSON.stringify(marker)},"ran");return new Packet()}`,
    );
    f.write("node_modules/edition/package.json", {
      name: "edition",
      type: "module",
      exports: {
        ".": {
          import: { types: "./import.d.mts", default: "./import.mjs" },
          require: { types: "./require.d.cts", default: "./require.cjs" },
        },
      },
    });
    f.write(
      "node_modules/edition/require.d.cts",
      'declare global{interface String{requiredNumber:number}} export declare class Packet{private a:number;edition:"require"}',
    );
    f.write(
      "node_modules/edition/import.d.mts",
      'declare global{interface String{importedString:string}} export declare class Packet{private b:string;edition:"import"}',
    );
    f.write(
      "node_modules/edition/require.cjs",
      'exports.Packet=class Packet{#a=1;edition="require"}',
    );
    f.write("node_modules/edition/import.mjs", 'export class Packet{#b="b";edition="import"}');
    ok(f.native("--noEmit"));
    {
      // Probe only: observe the same unpinned temporary path used by the
      // previously failing Windows oracle. The clean fixture below remains
      // authoritative and does not accept a missing native printer.
      using rawSession = openConfiguredProject(f.cfg, []);
      const raw = rawSession.base;
      const rawSource = raw.program.getSourceFile(entry);
      assert.ok(rawSource);
      const rawNode = rawSource.statements.find(ast.isVariableStatement)?.declarationList
        .declarations[0].initializer;
      assert.ok(rawNode && ast.isArrayLiteralExpression(rawNode));
      const actual = raw.checker.getTypeAtLocation(rawNode);
      const rawPrint = raw.checker.typeToTypeNode(actual, rawNode, NodeBuilderFlags.NoTruncation);
      const semantic = raw.program.getSemanticDiagnostics();
      const retried = raw.checker.typeToTypeNode(actual, rawNode, NodeBuilderFlags.NoTruncation);
      let owner = "unavailable";
      try {
        owner = packetOwner(raw.checker, actual).fileName;
      } catch (error) {
        owner = String(error);
      }
      console.log(
        "ARRAY_ORACLE_RAW",
        JSON.stringify({
          mode,
          config: f.cfg,
          pinnedConfig: nativeInputSpelling(f.cfg),
          entry,
          pinnedEntry: nativeInputSpelling(entry),
          source: rawSource.fileName,
          selectedRoots: raw.program.getRootFileNames(),
          sameNativeSource: raw.program.getSourceFile(rawSource.fileName) === rawSource,
          display: raw.checker.typeToString(actual),
          typeFlags: actual.flags,
          errorType: actual.isErrorType(),
          owner,
          semantic: semantic.map((d) => d.code),
          printer: rawPrint ? rawSession.api.printer.printNode(rawPrint).trim() : null,
          afterDiagnostics: retried ? rawSession.api.printer.printNode(retried).trim() : null,
        }),
      );
    }
    {
      // Use the same physically verified input spellings as the actual CLI.
      // Keep the CLI/native fixture calls using the original user paths.
      using session = openConfiguredProject(nativeInputSpelling(f.cfg), []);
      const base = session.base;
      const sf = base.program.getSourceFile(nativeInputSpelling(entry));
      assert.ok(sf);
      assert.equal(base.program.getSourceFile(sf.fileName), sf);
      assert.ok(base.program.getRootFileNames().includes(sf.fileName));
      const statement = sf.statements.find(ast.isVariableStatement);
      assert.ok(statement);
      const node = statement.declarationList.declarations[0].initializer;
      assert.ok(node && ast.isArrayLiteralExpression(node));
      const actual = base.checker.getTypeAtLocation(node);
      const originalOwner = base.program.getSourceFile(
        nativeInputSpelling(
          f.path(`node_modules/edition/${cjs ? "require.d.cts" : "import.d.mts"}`),
        ),
      );
      assert.ok(originalOwner);
      assert.equal(packetOwner(base.checker, actual), originalOwner);
      const printer = base.checker.typeToTypeNode(actual, node, NodeBuilderFlags.NoTruncation);
      console.log(
        "ARRAY_ORACLE_PINNED",
        JSON.stringify({
          mode,
          config: nativeInputSpelling(f.cfg),
          entry: nativeInputSpelling(entry),
          source: sf.fileName,
          selectedRoots: base.program.getRootFileNames(),
          sameNativeSource: base.program.getSourceFile(sf.fileName) === sf,
          display: base.checker.typeToString(actual),
          typeFlags: actual.flags,
          errorType: actual.isErrorType(),
          owner: originalOwner.fileName,
          semantic: base.program.getSemanticDiagnostics().map((d) => d.code),
          printer: printer ? session.api.printer.printNode(printer).trim() : null,
        }),
      );
      assert.ok(printer);
      // Native TS7.1.2 prints this without resolution-mode in both projects.
      const spelling = session.api.printer.printNode(printer).trim();
      assert.match(spelling, /import\("edition"\)\.Packet/u);
      const overlay = sf.text + `\nlet proof!: ${spelling};void proof;`;
      using nativePeer = session.open([[sf.fileName, overlay]]);
      const peer = session.select(nativePeer);
      const checked = peer.program.getSourceFile(sf.fileName);
      assert.equal(checked?.text, overlay);
      const declaration = checked?.statements.findLast(ast.isVariableStatement)?.declarationList
        .declarations[0];
      assert.ok(
        declaration?.type &&
          ast.isIdentifier(declaration.name) &&
          declaration.name.text === "proof",
      );
      const importedOwner = peer.program.getSourceFile(
        nativeInputSpelling(f.path("node_modules/edition/import.d.mts")),
      );
      assert.ok(importedOwner);
      assert.equal(
        packetOwner(peer.checker, peer.checker.getTypeFromTypeNode(declaration.type)),
        importedOwner,
      );
      const edition = (project: typeof base) =>
        project.program
          .getSourceFileNames()
          .filter((n) => /edition[\\/](?:require\.d\.cts|import\.d\.mts)$/u.test(n));
      assert.equal(edition(base).length, 1);
      assert.equal(edition(peer).length, cjs ? 2 : 1);
      const graph = retainsOrdinaryPeerInputs(
        base,
        peer,
        sf,
        (p) => p,
        (p) => p >= sf.text.length,
      );
      console.log(
        "ARRAY_ORACLE_MUTATION",
        JSON.stringify({
          mode,
          originalOwner: originalOwner.fileName,
          printedOwner: importedOwner.fileName,
          originalEdition: edition(base),
          peerEdition: edition(peer),
          graph,
        }),
      );
      assert.equal(graph, !cjs);
    }
    f.write(
      "src/ops.tmacro",
      `${meta}
      export function choose(good:Quote<(1|2)[]>,ignored:Quote<unknown>):Quote<number[]>{void ignored;return good}
      export function keep(v:Quote<unknown>):Quote<unknown>{return v}`,
    );
    const imports = `${source}import {choose,keep} from "./ops.tmacro" with {type:"macro"};`;
    const runtime = (code: string) =>
      ok(
        f.node(
          "--input-type=module",
          "-e",
          `const v=(await import(${JSON.stringify(pathToFileURL(f.path("out/main.mjs")).href)})).answer;${code}`,
        ),
      ).trim();
    if (cjs) {
      f.write("src/main.mts", imports + "export const answer=choose([1,2],[{v:mk()}]);");
      ok(f.native("--noEmit"));
      ok(f.mprog("build", "-p", f.cfg));
      const previous = [tree(f.path("out")), tree(f.path(".mprog"))];
      assert.equal(runtime('console.log(v.join(""))'), "12");
      assert.equal(existsSync(marker), false);
      f.write("src/main.mts", imports + "export const answer=keep([{v:mk()}]);");
      ok(f.native("--noEmit"));
      rejected(f.mprog("build", "-p", f.cfg), /Captured array construction changed/u);
      assert.equal(existsSync(marker), false);
      assert.deepEqual([tree(f.path("out")), tree(f.path(".mprog"))], previous);
    } else {
      f.write("src/main.mts", imports + "export const answer=keep([{v:mk()}]);");
      ok(f.native("--noEmit"));
      ok(f.mprog("build", "-p", f.cfg));
      assert.equal(existsSync(marker), false);
      const expanded = ok(f.mprog("expand", entry, "-p", f.cfg));
      assert.doesNotMatch(expanded, /\$mprog\$arrayPeer|import\("edition"\)\.Packet/u);
      assert.equal(runtime("console.log(v[0].v.edition)"), "import");
      assert.equal(readFileSync(marker, "utf8"), "ran");
    }
  });
}

test("private array import authority cannot borrow a new physical same-ID redirect", (t) => {
  const f = diskProject(t);
  f.write("tsconfig.json", config(["src/main.mts"]));
  const manifest = {
    name: "edition",
    version: "1.0.0",
    type: "module",
    exports: { types: "./index.d.mts", import: "./index.mjs" },
  };
  for (const [folder, n] of [
    ["node_modules/edition", 1],
    ["node_modules/dep/node_modules/edition", 2],
  ] as const) {
    f.write(`${folder}/package.json`, manifest);
    f.write(
      `${folder}/index.d.mts`,
      `export declare class Packet{private marker:${n};edition:${n}}`,
    );
  }
  f.write("node_modules/dep/package.json", {
    name: "dep",
    type: "module",
    exports: { types: "./index.d.mts", import: "./index.mjs" },
  });
  f.write("node_modules/dep/index.d.mts", 'export declare function mk():import("edition").Packet;');
  for (const knownPair of [false, true]) {
    const entry = f.write(
      "src/main.mts",
      'import {mk} from "dep";const ar=[{v:mk()}];' +
        (knownPair ? 'type Existing=import("edition").Packet;' : ""),
    );
    ok(f.native("--noEmit"));
    using session = openConfiguredProject(f.cfg, []);
    const base = session.base;
    const sf = base.program.getSourceFile(entry);
    assert.ok(sf);
    const overlay = sf.text + '\nlet proof!:import("edition").Packet[];void proof;';
    using snapshot = session.open([[sf.fileName, overlay]]);
    const peer = session.select(snapshot);
    const edited = peer.program.getSourceFile(sf.fileName);
    assert.ok(edited);
    assert.deepEqual(peer.program.getSemanticDiagnostics(), []);
    assert.deepEqual(
      [...peer.program.getSourceFileNames()].sort(),
      [...base.program.getSourceFileNames()].sort(),
    );
    const edge = dependencies(peer, edited).find((e) => e.offset >= sf.text.length);
    assert.ok(edge?.target && edge.checked);
    assert.notEqual(edge.target, edge.checked, "native package-ID redirect must be real");
    assert.equal(
      dependencies(base, sf).some((e) => e.target === edge.target && e.checked === edge.checked),
      knownPair,
    );
    assert.equal(
      retainsOrdinaryPeerInputs(
        base,
        peer,
        sf,
        (p) => p,
        (start, end) => start >= sf.text.length && end <= overlay.length,
      ),
      knownPair,
    );
  }
});
