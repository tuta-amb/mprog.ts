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

  /** A property read needs the actual selected initializer as well as its
   * declared member type. For an unambiguous literal producer, TS gives us
   * both declaration symbols: don't turn all sibling values into evidence.
   * A default-constructed, method-only class is equally transparent: no
   * initializer, decorator or user constructor can manufacture its receiver.
   * Opaque producers, spreads and computed layouts keep the whole-value path. */
  function projected(
    receiver: ast.Expression,
    names: readonly string[],
    dataSiblings: readonly string[] = [],
  ): boolean {
    let value = receiver;
    const aliases = new Set<ast.VariableDeclaration>();
    while (ast.isParenthesizedExpression(value) || ast.isIdentifier(value)) {
      check(value, true);
      if (ast.isParenthesizedExpression(value)) {
        value = value.expression;
        continue;
      }
      const refs = checker.getSymbolAtLocation(value)?.declarations;
      const d = refs?.length === 1 && paths.has(refs[0].path) ? refs[0].resolve() : undefined;
      if (
        !d ||
        !ast.isVariableDeclaration(d) ||
        !ast.isIdentifier(d.name) ||
        !d.initializer ||
        !ast.isVariableDeclarationList(d.parent) ||
        (d.parent.flags & ast.NodeFlags.BlockScoped) !== ast.NodeFlags.Const ||
        aliases.has(d)
      ) {
        return false;
      }
      aliases.add(d);
      value = d.initializer;
    }
    let owner: ast.ObjectLiteralExpression | ast.ClassDeclaration;
    if (
      ast.isObjectLiteralExpression(value) &&
      value.properties.every(
        (p) => !ast.isSpreadAssignment(p) && !ast.isComputedPropertyName(p.name),
      )
    ) {
      owner = value;
    } else if (
      ast.isNewExpression(value) &&
      ast.isIdentifier(value.expression) &&
      !value.arguments?.length &&
      !value.typeArguments?.length
    ) {
      const refs = checker.getSymbolAtLocation(value.expression)?.declarations;
      const cls = refs?.length === 1 && paths.has(refs[0].path) ? refs[0].resolve() : undefined;
      if (
        !cls ||
        !ast.isClassDeclaration(cls) ||
        cls.typeParameters?.length ||
        cls.heritageClauses?.length ||
        cls.modifiers?.some(ast.isDecorator) ||
        !cls.members.every(
          (m) =>
            (ast.isMethodDeclaration(m) ||
              ast.isGetAccessorDeclaration(m) ||
              ast.isSetAccessorDeclaration(m)) &&
            !ast.isComputedPropertyName(m.name) &&
            !m.modifiers?.some(ast.isDecorator),
        )
      ) {
        return false;
      }
      check(value.expression, true);
      if (cls.name) {
        check(cls.name, true);
      }
      owner = cls;
    } else {
      return false;
    }
    const supplied = checker.getTypeAtLocation(value);
    function ownMember(name: string) {
      const member = checker.getPropertyOfType(supplied, name);
      if (
        member?.declarations.length &&
        member.declarations.every((ref) => paths.has(ref.path) && ref.resolve()?.parent === owner)
      ) {
        return member;
      }
    }
    // A destructuring read can execute another getter, including one after
    // the selected read that mutates the captured object. Only skip sibling
    // reads of proven own data properties; don't infer purity from their type.
    for (const name of dataSiblings) {
      const member = ownMember(name);
      if (
        !ast.isObjectLiteralExpression(owner) ||
        name === "__proto__" ||
        !member ||
        !member.declarations.every((ref) => {
          const d = ref.resolve();
          return (
            d &&
            (ast.isPropertyAssignment(d) ||
              ast.isShorthandPropertyAssignment(d) ||
              ast.isMethodDeclaration(d))
          );
        })
      ) {
        return false;
      }
    }
    const members: TSSymbol[] = [];
    for (const name of names) {
      const member = ownMember(name);
      if (!member) {
        return false;
      }
      members.push(member);
    }
    // Don't memoize a partial receiver as a fully checked declaration. A later
    // whole-value use still has to certify its other members.
    for (const d of aliases) {
      check(d, true);
      check(d.name, true);
      if (d.type) {
        visit(d.type);
      }
    }
    check(value, true);
    check(owner, true);
    members.forEach(binding);
    return true;
  }

  /** A flat, inferred const binding reads the same native property as receiver.x.
   * Defaults, rest, computed keys, annotations and opaque producers keep the
   * whole-declaration check; their evidence need not come from one property. */
  function projectedBinding(element: ast.BindingElement): boolean {
    const pattern = element.parent;
    const declaration = pattern.parent;
    const key = element.propertyName ?? element.name;
    if (
      !ast.isObjectBindingPattern(pattern) ||
      !element.name ||
      !key ||
      !ast.isPropertyNameLiteral(key) ||
      !ast.isVariableDeclaration(declaration) ||
      declaration.type ||
      !declaration.initializer ||
      !ast.isVariableDeclarationList(declaration.parent) ||
      (declaration.parent.flags & ast.NodeFlags.BlockScoped) !== ast.NodeFlags.Const
    ) {
      return false;
    }
    const siblings: string[] = [];
    for (const part of pattern.elements) {
      const name = part.propertyName ?? part.name;
      if (
        part.dotDotDotToken ||
        part.initializer ||
        !part.name ||
        !ast.isIdentifier(part.name) ||
        !name ||
        !ast.isPropertyNameLiteral(name)
      ) {
        return false;
      }
      if (part !== element) {
        siblings.push(name.text);
      }
    }
    // Check the exposed member (possibly an annotation on the receiver), as
    // well as the actual property supplying it. Neither proves the whole object.
    const receiver = declaration.initializer;
    const member = checker.getPropertyOfType(checker.getTypeAtLocation(receiver), key.text);
    if (!member || !projected(receiver, [key.text], siblings)) {
      return false;
    }
    check(declaration, true);
    check(pattern, true);
    check(element.name, true);
    check(key, true);
    binding(member);
    return true;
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
    } else if (ast.isPropertyAccessExpression(node) && ast.isIdentifier(node.name)) {
      if (projected(node.expression, [node.name.text])) {
        visit(node.name);
        return;
      }
    } else if (ast.isElementAccessExpression(node)) {
      // An element expression has no declaration symbol of its own. Ask TS for
      // the member(s) named by its already-resolved key type; do not evaluate JS
      // keys or guess the contents of an arbitrary string/number index.
      const receiver = checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
      const key = checker.getTypeAtLocation(node.argumentExpression);
      const keys = key.isUnionType() ? key.getTypes() : [key];
      const names: string[] = [];
      for (const part of keys) {
        if (part.isStringLiteralType() || part.isNumberLiteralType()) {
          const name = String(part.value);
          binding(checker.getPropertyOfType(receiver, name));
          names.push(name);
        }
      }
      if (names.length && names.length === keys.length && projected(node.expression, names)) {
        visit(node.argumentExpression);
        return;
      }
    } else if (ast.isIdentifier(node)) {
      const parent = node.parent;
      binding(
        ast.isShorthandPropertyAssignment(parent)
          ? checker.getShorthandAssignmentValueSymbol(parent)
          : checker.getSymbolAtLocation(node),
      );
    } else if (ast.isBindingElement(node)) {
      if (projectedBinding(node)) {
        return;
      }
      visit(node.parent.parent);
    }
    node.forEachChild(visit);
  }

  return { visit, nativeType };
}
