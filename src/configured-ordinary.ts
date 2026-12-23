/** Bound ordinary package imports whose type condition is a native mapped
 * macro declaration. This classifies native bindings; it never loads a module. */
import * as ts from "typescript/ast";
import type { Project } from "typescript/sync";
import { isMacroSource, isMarked, location } from "./configured-native.ts";
import { type RuntimeEdge, runtimeReference } from "./configured-runtime.ts";
import { isEditorCompanion } from "./mapper-stage.ts";
import { requireSourceFile } from "./native-project.ts";

export function mappedTypeOwner(p: Project, spec: ts.Node) {
  if (!ts.isStringLiteral(spec) && !ts.isNoSubstitutionTemplateLiteral(spec)) {
    return;
  }
  const target = p.program.getResolvedModuleFromModuleSpecifier(spec);
  const owner = target && p.program.getSourceFile(target.resolvedFileName);
  return owner && isMacroSource(owner) ? owner : undefined;
}

export function conditionalImport(
  p: Project,
  stmt: ts.ImportDeclaration,
): RuntimeEdge[] | undefined {
  const spec = stmt.moduleSpecifier;
  if (isMarked(stmt) || !ts.isStringLiteral(spec)) {
    return;
  }
  const owner = mappedTypeOwner(p, spec);
  if (!owner) {
    return;
  }
  const names = stmt.importClause?.namedBindings;
  if (stmt.getSourceFile().isDeclarationFile || stmt.importClause?.phaseModifier) {
    throw location(
      spec,
      "This compile-only type dependency needs a verified standalone declaration before it can be published.",
    );
  }
  if (
    stmt.importClause?.name ||
    !names ||
    !ts.isNamedImports(names) ||
    !names.elements.length ||
    names.elements.some((item) => item.isTypeOnly) ||
    !p.program.getSourceFileMetadata(owner.fileName)?.isFromExternalLibrary
  ) {
    throw location(
      spec,
      'TypeScript selected a compile-only declaration without a verified ordinary named package import. Use a marked import with { type: "macro" } only for macro expansion.',
    );
  }
  const at = location(spec, "ordinary conditional import").message;
  return names.elements.map((item) => ({
    caller: spec.getSourceFile().fileName,
    alias: item.name.text,
    ref: runtimeReference(p, item, at, "conditional"),
  }));
}

export function verifyPublicConditionalUses(
  p: Project,
  sf: ts.SourceFile,
  targets: ReadonlySet<string>,
) {
  function visit(n: ts.Node) {
    if (
      ts.isIdentifier(n) &&
      isEditorCompanion(n.text) &&
      p.checker
        .getSymbolAtLocation(n)
        ?.declarations.some((d) => targets.has(d.resolve()?.getSourceFile().fileName ?? ""))
    ) {
      throw location(
        n,
        "The mapped package companion is private editor metadata, not a public declaration.",
      );
    }
    n.forEachChild(visit);
  }
  sf.forEachChild(visit);
}

/** Once ordinary type-only package edges have been disconnected for graph
 * discovery, no macro or generated supplement may remain reachable. */
export function verifyApplicationEdges(p: Project): void {
  let mapped: string | undefined;
  for (const name of p.program.getSourceFileNames()) {
    const sf = requireSourceFile(p.program, name);
    if (sf.canonicalSourceFileName || isMacroSource(sf)) {
      mapped ??= sf.canonicalSourceFileName ?? name;
      continue;
    }
    if (p.program.getSourceFileMetadata(name)?.isDefaultLibrary) {
      continue;
    }
    for (const spec of sf.imports) {
      if (ts.isImportDeclaration(spec.parent) && isMarked(spec.parent)) {
        throw location(
          spec,
          "The final configured application still contains a marked macro import.",
        );
      }
      if (mappedTypeOwner(p, spec)) {
        throw location(
          spec,
          "This compile-only edge has no verified ordinary executable target or standalone declaration.",
        );
      }
    }
  }
  if (mapped) {
    throw new Error(
      `${mapped}: the application graph still references compiler-owned macro output; a standalone declaration was not established.`,
    );
  }
}

export interface EdgeCut {
  readonly source: string;
  readonly removed: ReadonlySet<number>;
}
/** For graph discovery only. Unresolved names in this view are never proof,
 * source mappings or output. The empty export keeps an external module external. */
export function cutImports(sf: ts.SourceFile, imports: readonly ts.ImportDeclaration[]): EdgeCut {
  let text = sf.originalText;
  const removed = new Set<number>();
  for (const stmt of imports.toReversed()) {
    text = `${text.slice(0, stmt.getStart())}export {};${text.slice(stmt.end)}`;
    removed.add(stmt.moduleSpecifier.getStart());
  }
  return { source: text, removed };
}
