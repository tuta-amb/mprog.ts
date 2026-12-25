/** One checked native configured source graph, borrowed by the trusted build
 * registry. The mapper is a type view; it is never executable builder text. */
import * as ts from "typescript/ast";
import type { Symbol as NativeSymbol, Signature } from "typescript/sync";
import { loadMetaDeclarations, META_SPECIFIER } from "./ambient.ts";
import { makeShim } from "./compiler-shim.ts";
import { ConfiguredHostLoader } from "./configured-host-loader.ts";
import {
  type ConfiguredSession,
  isMacroSource,
  isMarked,
  location,
  reportDiagnostics,
  resolveMacroImport,
  sameFile,
} from "./configured-native.ts";
import { runtimeReference } from "./configured-runtime.ts";
import type { HostProject, HostSource } from "./host-project.ts";
import { createMacroRegistry } from "./macro-module.ts";
import { CALLER_VIEW, HOST_VIEW, isEditorCompanion } from "./mapper-stage.ts";
import { requireSourceFile } from "./native-project.ts";
import { projectMacro } from "./projection.ts";
import type { RuntimeBinding } from "./runtime.ts";
import { SourceMap } from "./staging.ts";

export function createConfiguredMacroRegistry(
  session: ConfiguredSession,
  definitions: ReadonlyMap<string, string>,
) {
  const p = session.base;
  const { program, checker } = p;
  reportDiagnostics(
    [
      ...program.getConfigFileParsingDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getProgramDiagnostics(),
      ...program.getSyntacticDiagnostics(),
    ],
    program,
  );

  const units = new Map<string, HostSource>();
  const implementations = new Map<string, HostSource>();
  const canonicalFiles = new Map<string, ts.SourceFile>();
  const metaSource = loadMetaDeclarations();
  let meta: ts.SourceFile | undefined;
  for (const [key, original] of definitions) {
    const canonical = requireSourceFile(program, key);
    if (
      !sameFile(canonical.fileName, key) ||
      !isMacroSource(canonical) ||
      canonical.originalText !== original ||
      canonical.supplementalSourceFileNames?.length !== 1
    ) {
      throw new Error(`${key}: no exact checked configured macro owner`);
    }
    const actual = requireSourceFile(program, canonical.supplementalSourceFileNames[0]);
    reportDiagnostics(
      program.getSemanticDiagnostics([actual.fileName, canonical.fileName]),
      program,
    );
    const initial = projectMacro(original);
    const { shim, editor } = makeShim(initial.text.slice(0, initial.implementationEnd), initial);
    if (!editor) {
      throw new Error(`${key}: missing native mapper stage evidence`);
    }
    const projection = projectMacro(original, editor.sites);
    // Reconstruct the deterministic projection only to recover authored stage
    // intervals. Its *entire* body and canonical signature must already be
    // checked in the actual selected native project at these paths.
    if (
      actual.originalText !== original ||
      !actual.canonicalSourceFileName ||
      !sameFile(actual.canonicalSourceFileName, key) ||
      actual.text !== projection.text + editor.callerCompanions ||
      canonical.text !== shim
    ) {
      throw new Error(
        `${key}: native mapper body or caller signature does not match its checked source`,
      );
    }
    const unit = {
      key,
      source: original,
      projection,
      path: actual.fileName,
      bridge: canonical.fileName,
    };
    units.set(key, unit);
    implementations.set(actual.fileName, unit);
    canonicalFiles.set(key, canonical);
    for (const stmt of actual.statements) {
      if (
        !ts.isImportDeclaration(stmt) ||
        !ts.isStringLiteral(stmt.moduleSpecifier) ||
        stmt.moduleSpecifier.text !== META_SPECIFIER
      ) {
        continue;
      }
      const target = program.getResolvedModuleFromModuleSpecifier(stmt.moduleSpecifier);
      const resolved = target && program.getSourceFile(target.resolvedFileName);
      if (
        !target ||
        !resolved ||
        !sameFile(target.resolvedFileName, resolved.fileName) ||
        resolved.text !== metaSource ||
        (meta && meta !== resolved)
      ) {
        throw location(
          stmt.moduleSpecifier,
          "The configured macro must use the same genuine checked mprog.ts/meta declaration.",
        );
      }
      meta = resolved;
    }
  }
  const aliases = new Map<number, ts.FunctionDeclaration>();
  const imports = new Map<ts.StringLiteral, HostSource>();
  // These aliases authorize host lowering only. Application calls are bound
  // separately by the driver. Never enroll private type-side dependencies of
  // an ordinary mapped package as executable code.
  for (const name of implementations.keys()) {
    const f = requireSourceFile(program, name);
    for (const stmt of f.statements) {
      if (!ts.isImportDeclaration(stmt) || !isMarked(stmt)) {
        continue;
      }
      const proof = resolveMacroImport(p, stmt);
      const target = units.get(proof.key);
      if (!target || target.path !== proof.implementation.fileName) {
        throw location(stmt, "The marked edge has no checked builder in this revision.");
      }
      if (ts.isStringLiteral(stmt.moduleSpecifier)) {
        imports.set(stmt.moduleSpecifier, target);
      }
      for (const binding of proof.bindings) {
        aliases.set(binding.localSymbol.id, binding.builder);
      }
    }
  }
  const sourceOf = (file: ts.SourceFile) => implementations.get(file.fileName);
  function declaration(n: ts.Identifier) {
    const s = checker.getSymbolAtLocation(n);
    if (!s) {
      return;
    }
    const imported = aliases.get(s.id);
    if (imported) {
      return imported;
    }
    // Local exported functions may merge the mapper's own type-only caller
    // companion namespace. The value declaration must still be the body.
    const d = s.valueDeclaration?.resolve();
    return d && ts.isFunctionDeclaration(d) && sourceOf(d.getSourceFile()) ? d : undefined;
  }

  for (const unit of units.values()) {
    const file = requireSourceFile(program, unit.path);
    const map = new SourceMap(unit.projection.spans);
    function authoredPrivate(name: ts.MemberName) {
      if (!isEditorCompanion(name.text)) {
        return;
      }
      const authored = map.fromGenerated(name.getStart());
      if (authored) {
        const lines = unit.source.slice(0, authored.start).split(/\r\n|[\r\n\u2028\u2029]/u);
        throw new Error(
          `${unit.key}:${lines.length}:${lines[lines.length - 1].length + 1}: The mapper's private editor signature is not authored builder syntax`,
        );
      }
    }
    function visit(n: ts.Node) {
      if (n.getStart() >= unit.projection.implementationEnd) {
        return;
      }
      if (ts.isQualifiedName(n) && ts.isIdentifier(n.left) && declaration(n.left)) {
        authoredPrivate(n.right);
      }
      if (
        ts.isImportTypeNode(n) &&
        ts.isLiteralTypeNode(n.argument) &&
        ts.isStringLiteral(n.argument.literal) &&
        n.qualifier &&
        ts.isQualifiedName(n.qualifier)
      ) {
        const target = program.getResolvedModuleFromModuleSpecifier(n.argument.literal);
        const resolved = target && program.getSourceFile(target.resolvedFileName);
        if (resolved && units.has(resolved.fileName)) {
          authoredPrivate(n.qualifier.right);
        }
      }
      n.forEachChild(visit);
    }
    visit(file);
  }

  function unwrap(expression: ts.Expression): ts.Identifier | undefined {
    if (!ts.isAsExpression(expression)) {
      return;
    }
    let outer: ts.AsExpression | undefined;
    if (ts.isAsExpression(expression.expression)) {
      outer = expression;
    } else if (
      ts.isAsExpression(expression.parent) &&
      expression.parent.expression === expression
    ) {
      outer = expression.parent;
    }
    if (
      !outer ||
      !ts.isAsExpression(outer.expression) ||
      outer.expression.type.kind !== ts.SyntaxKind.UnknownKeyword ||
      !ts.isIdentifier(outer.expression.expression) ||
      !ts.isTypeReferenceNode(outer.type) ||
      !ts.isQualifiedName(outer.type.typeName) ||
      !ts.isIdentifier(outer.type.typeName.left)
    ) {
      return;
    }
    const id = outer.expression.expression;
    const member = outer.type.typeName.right;
    if (
      id.text !== outer.type.typeName.left.text ||
      (member.text !== HOST_VIEW && member.text !== CALLER_VIEW)
    ) {
      return;
    }
    const unit = sourceOf(id.getSourceFile());
    // Only compiler-generated cast tokens verified against the exact mapped
    // projection can be transparent. An authored as-cast is never evidence.
    const projected = unit?.projection.hoverAliases.find(
      (h) =>
        h.generatedCopy === id.getStart() &&
        h.generatedStart === member.getStart() &&
        h.generatedLength === member.getWidth(),
    );
    return projected ? id : undefined;
  }

  function range(
    n: ts.Expression,
    map: SourceMap,
  ): ReturnType<NonNullable<HostProject["configured"]>["range"]> {
    const from = map.fromGenerated(n.getStart());
    const to = map.fromGenerated(n.end - 1);
    if (from && to) {
      return { from, to };
    }
    if (ts.isParenthesizedExpression(n)) {
      const id = unwrap(n.expression);
      if (id) {
        const start = map.fromGenerated(id.getStart());
        const end = map.fromGenerated(id.end - 1);
        if (start && end) {
          return { from: from ?? start, to: to ?? end };
        }
      }
      const inner = range(n.expression, map);
      if (inner) {
        return { from: from ?? inner.from, to: to ?? inner.to };
      }
    }
    if (ts.isExpressionWithTypeArguments(n)) {
      const inner = range(n.expression, map);
      if (inner && to) {
        return { from: from ?? inner.from, to };
      }
    }
    const id = unwrap(n);
    if (id) {
      const start = map.fromGenerated(id.getStart());
      const end = map.fromGenerated(id.end - 1);
      if (start && end) {
        return { from: start, to: end };
      }
    }
  }

  function signature(
    builder: ts.FunctionDeclaration,
    selected: Signature,
    stage: "build" | "caller",
  ) {
    const d = selected.declaration?.resolve();
    if (!d || !builder.name) {
      return false;
    }
    if (stage === "build" && d === builder) {
      return true;
    }
    const unit = sourceOf(builder.getSourceFile());
    const canonical = unit && canonicalFiles.get(unit.key);
    if (!unit || !canonical) {
      return false;
    }
    const func = canonical.statements.find(
      (s): s is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(s) && s.name?.text === builder.name?.text,
    );
    if (!func?.name) {
      return false;
    }
    if (stage === "caller" && d === func) {
      return true;
    }
    if (!ts.isFunctionTypeNode(d) || !ts.isTypeAliasDeclaration(d.parent)) {
      return false;
    }
    const alias = d.parent;
    if (
      alias.name.text !== (stage === "build" ? HOST_VIEW : CALLER_VIEW) ||
      !ts.isModuleBlock(alias.parent) ||
      !ts.isModuleDeclaration(alias.parent.parent) ||
      !ts.isIdentifier(alias.parent.parent.name)
    ) {
      return false;
    }
    const ns = alias.parent.parent;
    const owner = stage === "build" ? func : builder;
    return (
      ns.name.text === builder.name.text &&
      ns.getSourceFile() === owner.getSourceFile() &&
      checker.getSymbolAtLocation(ns.name)?.id ===
        checker.getSymbolAtLocation(owner.name as ts.Identifier)?.id
    );
  }
  function runtimeImport(
    _identifier: ts.Identifier,
    symbol: NativeSymbol,
    at: string,
  ): RuntimeBinding | undefined {
    if (aliases.has(symbol.id)) {
      return;
    }
    const local = symbol.declarations.length === 1 ? symbol.declarations[0].resolve() : undefined;
    if (!local) {
      return;
    }
    let statement: ts.Node | undefined = local;
    while (statement && !ts.isImportDeclaration(statement) && !ts.isSourceFile(statement)) {
      statement = statement.parent;
    }
    if (
      !statement ||
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text === META_SPECIFIER ||
      isMarked(statement)
    ) {
      return;
    }
    if (!ts.isImportSpecifier(local)) {
      return {
        failure: `${at}: runtime transport: only native named ordinary ESM imports can be carried by a quote`,
      };
    }
    try {
      return { ref: runtimeReference(p, local, at) };
    } catch (error) {
      // The proof is pure; this unsupported edge is only operational if the
      // quote survives the actual demand/splice sequence.
      return { failure: error instanceof Error ? error.message : String(error) };
    }
  }
  const loader = new ConfiguredHostLoader(session);
  const registry = createMacroRegistry(definitions, (key) => {
    const root = units.get(key);
    if (!root || !meta) {
      throw new Error(`${key}: no native configured builder or meta declaration`);
    }
    const metaPath = meta.fileName;
    return {
      withAuthorPeer: (file, edits, inspect) =>
        session.withAuthorPeer(file, edits, ({ checker, program, diagnostics, ambientRoot }) =>
          inspect({ checker, program, diagnostics, ambientRoot, meta: { fileName: metaPath } }),
        ),
      recoverAuthorDiagnostics: session.recoverAuthorDiagnostics,
      root,
      program,
      checker,
      meta,
      metaSource,
      reachable: [...units.values()],
      sourceOf,
      imported: (specifier) => imports.get(specifier),
      configured: {
        declaration,
        unwrap,
        range,
        signature,
        runtimeImport,
        ordinaryDependency: (stmt, at, required) => loader.dependency(stmt, at, required),
      },
      // The owning configured session retains this checker until the build is
      // done, including a closed type recipe borrowed by an actual entry.
      [Symbol.dispose]() {},
    };
  });
  return {
    prepare: registry.prepare,
    observations: () => loader.observations(),
    [Symbol.dispose]() {
      try {
        registry[Symbol.dispose]();
      } finally {
        loader[Symbol.dispose]();
      }
    },
  };
}
