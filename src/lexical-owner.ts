import * as ast from "typescript/ast";
import type { Checker, Symbol as TSSymbol, Type } from "typescript/sync";

export function receiverOwner(n: ast.Node, meaning: "value" | "type" = "value") {
  let current = n;
  while (current.parent && !ast.isSourceFile(current)) {
    const parent = current.parent;
    // A class and its members do not provide a receiver for the expressions
    // that decorate them. Nested ordinary functions have already been seen.
    if (ast.isDecorator(current)) {
      const cls = ast.isClassLikeDeclaration(parent) ? parent : parent.parent;
      if (ast.isClassLikeDeclaration(cls)) {
        current = cls;
        continue;
      }
    }
    // A member's key is evaluated while constructing the object/class, not
    // by calling its method or initializing a field on an instance. Only
    // bypass these owners on the *name* edge; defaults and bodies keep them.
    if (
      "name" in parent &&
      parent.name === current &&
      (ast.isFunctionLike(parent) || ast.isClassElement(parent))
    ) {
      current = ast.isClassLikeDeclaration(parent.parent) ? parent.parent : parent;
      continue;
    }
    // Likewise, 'extends expr' runs in the surrounding lexical context.
    if (
      ast.isClassLikeDeclaration(parent) &&
      ast.isHeritageClause(current) &&
      current.token === ast.SyntaxKind.ExtendsKeyword
    ) {
      current = parent;
      continue;
    }
    if (
      ast.isClassLikeDeclaration(parent) ||
      (meaning === "type" && ast.isInterfaceDeclaration(parent))
    ) {
      return parent;
    }
    if (
      ast.isFunctionLike(parent) &&
      !ast.isArrowFunction(parent) &&
      !ast.isFunctionOrConstructorTypeNode(parent) &&
      (meaning === "value" || ("body" in parent && parent.body))
    ) {
      // A polymorphic 'this' in a member names its containing type, not
      // the method or the runtime value passed in that method's this slot.
      if (meaning === "type" && ast.isClassLikeDeclaration(parent.parent)) {
        return parent.parent;
      }
      return parent;
    }
    current = parent;
  }
}

export function lexicalPrivateMember(
  checker: Checker,
  name: string,
  context: ast.Node,
): TSSymbol | undefined {
  // Private names are lexical even on receivers of type 'any', where TS's
  // ordinary property lookup has no symbol. Ask the checker for the brand
  // actually visible here on each enclosing class's instance/static side.
  for (let p: ast.Node | undefined = context; p; p = p.parent) {
    if (!ast.isClassLikeDeclaration(p)) {
      continue;
    }
    const cls = checker.getSymbolOfDeclaration(p);
    if (!cls) {
      continue;
    }
    const lookup = (type: Type) => checker.getPrivateIdentifierPropertyOfType(type, name, context);
    const member =
      lookup(checker.getDeclaredTypeOfSymbol(cls)) ?? lookup(checker.getTypeOfSymbol(cls));
    if (member) {
      return member;
    }
  }
}
