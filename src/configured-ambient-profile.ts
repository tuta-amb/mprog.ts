/** Native declarations contributing to a project's ambient scope. Module
 * resolution alone cannot identify an implicit global type supplier. */
import * as ts from "typescript/ast";
import {
  type Symbol as NativeSymbol,
  type NodeHandle,
  type Project,
  SymbolFlags,
} from "typescript/sync";
import { requireSourceFile } from "./native-project.ts";

export function ambientContributors(
  p: Project,
  compilerOwned: (sf: ts.SourceFile) => boolean = (sf) => !!sf.contentMapper,
) {
  return p.program.getSourceFileNames().filter((name) => {
    const sf = requireSourceFile(p.program, name);
    return (
      !sf.canonicalSourceFileName &&
      !compilerOwned(sf) &&
      (sf.moduleAugmentations.length ||
        sf.ambientModuleNames.length ||
        (!sf.externalModuleIndicator && !sf.commonJsModuleIndicator))
    );
  });
}

function selected(
  p: Project,
  spec: ts.StringLiteralLikeNode,
): readonly (NativeSymbol | undefined)[] {
  const parent = spec.parent;
  let bindings: ts.NamedImportBindings | ts.NamedExportBindings | undefined;
  if (ts.isImportDeclaration(parent)) {
    bindings = parent.importClause?.namedBindings;
  } else if (ts.isExportDeclaration(parent)) {
    bindings = parent.exportClause;
  }
  if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
    const names = bindings.elements.filter((item) => !item.isTypeOnly).map((item) => item.name);
    if (ts.isImportDeclaration(parent) && parent.importClause?.name) {
      names.push(parent.importClause.name);
    }
    return p.checker.getSymbolAtLocation(names);
  }
  if (ts.isImportDeclaration(parent) && parent.importClause?.name && !bindings) {
    return [p.checker.getSymbolAtLocation(parent.importClause.name)];
  }
  if (ts.isImportDeclaration(parent) && !bindings) {
    return [];
  }
  const target = p.program.getResolvedModuleFromModuleSpecifier(spec);
  const file = target && p.program.getSourceFile(target.resolvedFileName);
  const module = file && p.checker.getSymbolAtLocation(file);
  return module ? p.checker.getExportsOfModule(module) : [];
}

function uses(p: Project, declaration: ts.Node) {
  const syntax: ts.Node[] = [];
  const implicit: ts.Node[] = [];
  function visit(n: ts.Node) {
    if (ts.isIdentifier(n)) {
      syntax.push(n);
    }
    // This includes implicit owners such as array notation and a whole
    // imported module type, neither of which names its container.
    if (ts.isTypeNode(n)) {
      implicit.push(n);
    }
    n.forEachChild(visit);
  }
  visit(declaration);
  const result = p.checker.getSymbolAtLocation(syntax);
  for (const type of p.checker.getTypeAtLocation(implicit)) {
    result.push(type.getAliasSymbol(), type.getSymbol());
  }
  return result;
}

/** Only when the native explicit or ambient dependency graphs differ: follow
 * the actual declarations reachable from the selected names. No structural type printer
 * or comparison of opaque symbol/type IDs across checkers. */
export function verifySelectedDeclarations(
  base: Project,
  next: Project,
  left: ts.StringLiteralLikeNode,
  right: ts.StringLiteralLikeNode,
  checked: Set<string>,
  fail: (reason: string) => never,
): void {
  const pending: [NodeHandle, NodeHandle][] = [];
  const seen = new Set<string>();
  function family(p: Project, symbol: NativeSymbol | undefined) {
    const target =
      symbol && symbol.flags & SymbolFlags.Alias ? p.checker.getAliasedSymbol(symbol) : symbol;
    return (target?.declarations ?? []).filter((d) => {
      // A mapped callable's generated type-only namespace is editor metadata,
      // not another public signature or a required executable declaration.
      if (d.kind !== ts.SyntaxKind.ModuleDeclaration) {
        return true;
      }
      return !d.resolve()?.getSourceFile().contentMapper?.startsWith("mprog.ts@");
    });
  }
  function compare(
    a: readonly (NativeSymbol | undefined)[],
    b: readonly (NativeSymbol | undefined)[],
  ) {
    if (a.length !== b.length) {
      fail(`the ambient declaration bindings for ${left.text} changed`);
    }
    for (const [index, symbol] of a.entries()) {
      const old = family(base, symbol);
      const now = family(next, b[index]);
      if (old.length !== now.length) {
        fail(`the merged native declarations of ${symbol?.name ?? left.text} changed`);
      }
      for (const [i, d] of old.entries()) {
        const other = now[i];
        if (d.path !== other.path || d.index !== other.index || d.kind !== other.kind) {
          fail(
            `${symbol?.name ?? left.text} changed declaration owner from ${d.path} to ${other.path}`,
          );
        }
        const key = JSON.stringify([d.path, d.index]);
        if (!checked.has(key) && !seen.has(key)) {
          seen.add(key);
          pending.push([d, other]);
        }
      }
    }
  }
  compare(selected(base, left), selected(next, right));
  while (pending.length) {
    const handles = pending.pop();
    if (!handles) {
      break;
    }
    // Fail closed for a broad namespace rather than infer its ambient meaning.
    if (seen.size > 30000) {
      fail("the selected ambient declaration family exceeds the native evidence budget");
    }
    const a = handles[0].resolve();
    const b = handles[1].resolve();
    if (!a || !b || a.getText() !== b.getText()) {
      fail("the selected ambient declaration source changed");
    }
    compare(uses(base, a), uses(next, b));
  }
  for (const key of seen) {
    checked.add(key);
  }
}
