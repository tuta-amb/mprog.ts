import * as ts from "typescript/ast";
import { type Checker, type Symbol as NativeSymbol, SymbolFlags } from "typescript/sync";

/** A var declaration in a simple catch can declare one function-scoped
 * symbol but write another lexical symbol. Keep TS's two native answers;
 * do not infer this exception by matching identifier text. */
export function catchWrite(checker: Checker, node: ts.Identifier, declared: NativeSymbol) {
  let declaration = node.parent;
  if (!("name" in declaration) || declaration.name !== node) {
    return;
  }
  while (ts.isBindingElement(declaration)) {
    declaration = declaration.parent.parent;
  }
  if (!ts.isVariableDeclaration(declaration)) {
    return;
  }
  const list = declaration.parent;
  if (!ts.isVariableDeclarationList(list) || list.flags & ts.NodeFlags.BlockScoped) {
    return;
  }
  const loop = list.parent;
  if (
    !declaration.initializer &&
    !((ts.isForInStatement(loop) || ts.isForOfStatement(loop)) && list === loop.initializer)
  ) {
    return;
  }
  const lexical = checker.resolveName(node.text, SymbolFlags.Value, node);
  if (!lexical || lexical.id === declared.id) {
    return;
  }
  const target = lexical.declarations[0]?.resolve();
  if (
    target &&
    ts.isVariableDeclaration(target) &&
    ts.isCatchClause(target.parent) &&
    ts.isIdentifier(target.name)
  ) {
    return target.name;
  }
}
