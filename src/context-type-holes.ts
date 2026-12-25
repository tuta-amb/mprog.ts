/** Bind a proof-only peer's type syntax to the exact reflected operand whose
 * token will be available at construction. Native Type equality alone cannot
 * assign a runtime ordinal: two different tokens can both have type Type<T>. */
import * as ast from "typescript/ast";
import type { Checker, Type } from "typescript/sync";
import type { Projection, QuoteRegion } from "./projection.ts";

function declarationOf(checker: Checker, name: ast.Node) {
  const declarations = checker.getSymbolAtLocation(name)?.declarations;
  return declarations?.length === 1 ? declarations[0].resolve() : undefined;
}
export function contextTypeHoles(
  checker: Checker,
  file: ast.SourceFile,
  projection: Projection,
  quote: QuoteRegion,
  move: (offset: number) => number,
) {
  const aliases = new Map<ast.Node, { index: number; carrier: Type; payload: Type }>();
  for (const [index, hole] of quote.holes.entries()) {
    const projected = projection.typeHoles.get(hole.start);
    const use = projection.holeSites.get(hole.start);
    if (hole.category !== "type" || !projected || use === undefined) {
      continue;
    }
    const token = ast.getTokenAtPosition(file, move(use));
    const ref = token.parent;
    const arg = ast.isTypeReferenceNode(ref) && ref.typeArguments?.[0];
    if (
      !arg ||
      ref.typeName !== token ||
      token.getStart() !== move(use) ||
      ref.typeArguments?.length !== 1 ||
      !ast.isTypeQueryNode(arg) ||
      !ast.isIdentifier(arg.exprName)
    ) {
      continue;
    }
    const alias = declarationOf(checker, token);
    const witness = declarationOf(checker, arg.exprName);
    if (
      !alias ||
      !ast.isTypeAliasDeclaration(alias) ||
      alias.getSourceFile() !== file ||
      alias.name.getStart() !== move(projected.alias) ||
      !witness ||
      !ast.isVariableDeclaration(witness) ||
      witness.getSourceFile() !== file ||
      witness.name.getStart() !== move(projected.witness)
    ) {
      continue;
    }
    const carrier = checker.getTypeFromTypeNode(arg);
    const payload = checker.getTypeFromTypeNode(ref);
    if (!carrier.isErrorType() && !payload.isErrorType()) {
      aliases.set(alias, { index, carrier, payload });
    }
  }
  if (!aliases.size) {
    return;
  }
  return (node: ast.TypeReferenceNode) => {
    const declaration = declarationOf(checker, node.typeName);
    const slot = declaration && aliases.get(declaration);
    const args = node.typeArguments;
    if (
      slot &&
      args?.length === 1 &&
      checker.getTypeFromTypeNode(args[0]).id === slot.carrier.id &&
      checker.getTypeFromTypeNode(node).id === slot.payload.id
    ) {
      return slot.index;
    }
  };
}
