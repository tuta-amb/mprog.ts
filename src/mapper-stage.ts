/** Native binder-only mapper view selection. No package resolution or builder
 * execution happens here. The native configured program checks each companion
 * type against the actual selected macro declaration. */
import * as ast from "typescript/ast";
import type { Checker } from "typescript/sync";
import type { CheckedCallee, Projection } from "./projection.ts";
import { needsStatementSeparator } from "./statement-list.ts";

export const HOST_VIEW = "$mprog$host";
export const CALLER_VIEW = "$mprog$caller";
export function isEditorCompanion(name: string): boolean {
  return (
    name === HOST_VIEW ||
    name === CALLER_VIEW ||
    name === `${HOST_VIEW}$at` ||
    name === `${CALLER_VIEW}$at`
  );
}

export function editorSites(
  file: ast.SourceFile,
  checker: Checker,
  projection: Projection,
  exports: readonly ast.Identifier[],
): readonly CheckedCallee[] {
  const marked = new Set<number>();
  const local = new Set<number>();
  for (const name of exports) {
    const s = checker.getSymbolAtLocation(name);
    if (s) {
      local.add(s.id);
    }
  }
  for (const stmt of file.statements) {
    if (!ast.isImportDeclaration(stmt)) {
      continue;
    }
    const clause = stmt.importClause;
    const list = clause?.namedBindings;
    if (
      !clause ||
      ast.isTypeOnlyImportDeclaration(clause) ||
      !list ||
      !ast.isNamedImports(list) ||
      stmt.attributes?.attributes.length !== 1
    ) {
      continue;
    }
    const attr = stmt.attributes.attributes[0];
    if (
      attr.name.text !== "type" ||
      !ast.isStringLiteral(attr.value) ||
      attr.value.text !== "macro"
    ) {
      continue;
    }
    for (const elem of list.elements) {
      const symbol = !elem.isTypeOnly && checker.getSymbolAtLocation(elem.name);
      if (symbol) {
        marked.add(symbol.id);
      }
    }
  }
  const sites: CheckedCallee[] = [];
  function authored(n: ast.Node, end = n.end) {
    const at = n.getStart();
    const span = projection.spans.find(
      (s) => s.generatedStart <= at && end <= s.generatedStart + s.length,
    );
    if (!span) {
      return;
    }
    const start = span.sourceStart + at - span.generatedStart;
    return { start, end: start + end - at, stage: span.stage };
  }
  function view(n: ast.Identifier, stage: number) {
    const p = n.parent;
    const symbol = ast.isShorthandPropertyAssignment(p)
      ? checker.getShorthandAssignmentValueSymbol(p)
      : checker.getSymbolAtLocation(n);
    if (!symbol) {
      return;
    }
    if (stage === 0 && marked.has(symbol.id)) {
      return HOST_VIEW;
    }
    if (stage > 0 && local.has(symbol.id)) {
      return CALLER_VIEW;
    }
  }
  function visit(n: ast.Node): void {
    if (ast.isImportDeclaration(n) || n.getStart() >= projection.implementationEnd) {
      return;
    }
    if (ast.isTypeQueryNode(n)) {
      if (ast.isIdentifier(n.exprName)) {
        const range = authored(n, n.exprName.end);
        const name = authored(n.exprName);
        const member = name && view(n.exprName, name.stage);
        if (range && name && member) {
          const hoverMember = member + (n.typeArguments?.length ? "$at" : "");
          sites.push({
            ...range,
            kind: "typeQuery",
            nameStart: name.start,
            view: `.${hoverMember}`,
            hoverMember,
          });
        }
      }
      // Qualified queries require an entity name, not a value cast. Native
      // function properties have the same type in the two callable views.
      n.typeArguments?.forEach(visit);
      return;
    }
    if (ast.isIdentifier(n) && !ast.isPartOfTypeNode(n)) {
      const p = n.parent;
      // A type namespace prefix is not a value expression. Native
      // isPartOfTypeNode can report false for the left side of A.B.
      if (ast.isQualifiedName(p)) {
        return;
      }
      const shorthand = ast.isShorthandPropertyAssignment(p) && p.name === n;
      if (
        !shorthand &&
        (("name" in p && p.name === n) ||
          ("label" in p && p.label === n) ||
          (ast.isBindingElement(p) && p.propertyName === n))
      ) {
        return;
      }
      const range = authored(n);
      const member = range && view(n, range.stage);
      if (range && member) {
        sites.push({
          ...range,
          view: `${n.getText()}.${member}`,
          hoverMember: member,
          kind: shorthand ? "shorthand" : "expression",
          leadingTerminator: needsStatementSeparator(n),
        });
      }
      return;
    }
    n.forEachChild(visit);
  }
  visit(file);
  sites.sort((a, b) => a.start - b.start);
  return sites;
}
