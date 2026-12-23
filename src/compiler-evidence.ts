import * as ast from "typescript/ast";
import { type Checker, SymbolFlags, type Symbol as TSSymbol, type Type } from "typescript/sync";

/** A recovered member can be assignable even when neither the operand nor
 * the parameter is an error type. Trace native bindings back to the actual
 * declarations that supplied the evidence, in this snapshot only. */
export function checkDependencies(
  checker: Checker,
  sources: readonly ast.SourceFile[],
  check: (node: ast.Node, shallow?: boolean) => void,
  applications: ReadonlySet<ast.CallExpression>,
  at: (node: ast.Node, message: string) => Error,
) {
  const paths = new Set(sources.map((s) => s.path));
  const symbols = new Set<number>();
  const types = new Set<number>();
  const visited = new Set<ast.Node>();

  function binding(symbol: TSSymbol | undefined): void {
    if (!symbol || symbols.has(symbol.id)) {
      return;
    }
    symbols.add(symbol.id);
    for (const ref of symbol.declarations) {
      if (paths.has(ref.path)) {
        const declaration = ref.resolve();
        if (declaration) {
          visit(declaration);
        }
      }
    }
    if (symbol.flags & SymbolFlags.Alias) {
      binding(checker.getImmediateAliasedSymbol(symbol));
    }
  }

  function nativeType(type: Type, site: ast.Node): void {
    if (type.isErrorType()) {
      throw at(site, "A TypeScript error-recovery type cannot certify this macro application");
    }
    if (types.has(type.id)) {
      return;
    }
    types.add(type.id);
    binding(type.getAliasSymbol());
    binding(type.getSymbol());
    const argument = (t: Type) => nativeType(t, site);
    type.getAliasTypeArguments().forEach(argument);
    if (type.isTypeReference()) {
      checker.getTypeArguments(type).forEach(argument);
    } else if (type.isUnionType() || type.isIntersectionType()) {
      type.getTypes().forEach(argument);
    }
  }

  // A function may contain unrelated suppressed statements. Its signature
  // and return expressions supply the value, including inferred returns.
  function returns(node: ast.Node): void {
    if (ast.isReturnStatement(node)) {
      visit(node);
    } else if (!ast.isFunctionLike(node)) {
      node.forEachChild(returns);
    }
  }

  function visit(node: ast.Node): void {
    if (visited.has(node) || ast.isSourceFile(node) || ast.isModuleDeclaration(node)) {
      return;
    }
    visited.add(node);
    // Each marked call has its own obligation. In particular, don't trace a
    // strict-data initializer through a surrounding suspended syntax operand.
    if (ast.isCallExpression(node) && applications.has(node)) {
      return;
    }
    if (ast.isFunctionLikeDeclaration(node) && node.body && ast.isBlock(node.body)) {
      node.forEachChild((child) => {
        if (child === node.body) {
          returns(child);
        } else {
          visit(child);
        }
      });
      return;
    }
    // Attribute only diagnostics on the nodes actually visited. A container
    // such as a variable initialized by a function also spans its whole body.
    check(node, true);
    if (ast.isImportSpecifier(node) || ast.isNamespaceImport(node) || ast.isImportClause(node)) {
      const clause = ast.isImportSpecifier(node) ? node.parent.parent : node;
      const owner = ast.isNamespaceImport(clause) ? clause.parent.parent : clause.parent;
      if (ast.isImportDeclaration(owner)) {
        check(owner.moduleSpecifier);
      }
    } else if (ast.isExportSpecifier(node)) {
      const owner = node.parent.parent;
      if (ast.isExportDeclaration(owner) && owner.moduleSpecifier) {
        check(owner.moduleSpecifier);
      }
    } else if (ast.isElementAccessExpression(node)) {
      // An element expression has no declaration symbol of its own. Ask TS for
      // the member(s) named by its already-resolved key type; do not evaluate JS
      // keys or guess the contents of an arbitrary string/number index.
      const receiver = checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
      const key = checker.getTypeAtLocation(node.argumentExpression);
      for (const part of key.isUnionType() ? key.getTypes() : [key]) {
        if (part.isStringLiteralType() || part.isNumberLiteralType()) {
          binding(checker.getPropertyOfType(receiver, String(part.value)));
        }
      }
    } else if (ast.isIdentifier(node)) {
      const parent = node.parent;
      binding(
        ast.isShorthandPropertyAssignment(parent)
          ? checker.getShorthandAssignmentValueSymbol(parent)
          : checker.getSymbolAtLocation(node),
      );
    } else if (ast.isBindingElement(node)) {
      visit(node.parent.parent);
    }
    node.forEachChild(visit);
  }

  return { visit, nativeType };
}
