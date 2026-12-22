/** A type/name hole cannot contain an arbitrary value expression in native TS
 * grammar. Its check-only witness is moved, but its lexical context is not. */
import * as ts from "typescript/ast";
import { type Checker, SymbolFlags, type Symbol as TSSymbol, type Type } from "typescript/sync";
import type { SourceMap } from "./staging.ts";

export interface RelocatedWitness {
  readonly sourceStart: number;
  readonly sourceEnd: number;
  readonly generatedUse: number;
}

/** Reconcile moved operands with the actual receiving scope using TS's own
 * resolver. Declarations inside the operand travel with it; never rebind them.
 * Inner operands have precedence if a quote/splice nests inside a witness. */
export function witnessScopes(
  file: ts.SourceFile,
  checker: Checker,
  map: SourceMap,
  relocated: readonly RelocatedWitness[],
) {
  const sites = [...relocated]
    .sort((a, b) => a.sourceEnd - a.sourceStart - (b.sourceEnd - b.sourceStart))
    .map((site) => ({ ...site, context: ts.getTokenAtPosition(file, site.generatedUse) }));

  function relevant(start: number, declaration: ts.Node | undefined) {
    const dec =
      declaration?.getSourceFile() === file
        ? map.fromGenerated(declaration.getStart())?.start
        : undefined;
    return sites.filter(
      (site) =>
        site.sourceStart <= start &&
        start < site.sourceEnd &&
        (dec === undefined || dec < site.sourceStart || dec >= site.sourceEnd),
    );
  }
  function resolve(
    n: ts.Identifier,
    start: number,
    projected: TSSymbol | undefined,
  ): TSSymbol | undefined {
    // Qualified type names have a namespace head; typeof is a value query,
    // not a use of the type name with the same spelling.
    if (!sites.length) {
      return projected;
    }
    let name: ts.EntityName = n;
    while (ts.isQualifiedName(name.parent) && name.parent.left === name) {
      name = name.parent;
    }
    let meaning = SymbolFlags.Value;
    if (!(ts.isTypeQueryNode(name.parent) && name.parent.exprName === name)) {
      if (name !== n) {
        meaning = SymbolFlags.Namespace;
      } else if (ts.isPartOfTypeNode(n)) {
        meaning = SymbolFlags.Type;
      }
    }
    const declaration = projected?.declarations[0]?.resolve();
    for (const site of relevant(start, declaration)) {
      const original = checker.resolveName(n.text, meaning, site.context);
      if (original && original.id !== projected?.id) {
        return original;
      }
    }
    return projected;
  }
  function lexicalPrivateMember(name: string, context: ts.Node): TSSymbol | undefined {
    // Private names are lexical even on receivers of type 'any', where TS's
    // ordinary property lookup has no symbol. Ask the checker for the brand
    // actually visible here on each enclosing class's instance/static side.
    for (let p: ts.Node | undefined = context; p; p = p.parent) {
      if (!ts.isClassLikeDeclaration(p)) {
        continue;
      }
      const cls = checker.getSymbolOfDeclaration(p);
      if (!cls) {
        continue;
      }
      const lookup = (type: Type) =>
        checker.getPrivateIdentifierPropertyOfType(type, name, context);
      const member =
        lookup(checker.getDeclaredTypeOfSymbol(cls)) ?? lookup(checker.getTypeOfSymbol(cls));
      if (member) {
        return member;
      }
    }
  }
  function privateBrand(n: ts.PrivateIdentifier, start: number, projected: TSSymbol | undefined) {
    const original = projected ?? lexicalPrivateMember(n.text, n);
    if (!sites.length) {
      return original;
    }
    const declaration = original?.declarations[0]?.resolve();
    for (const site of relevant(start, declaration)) {
      const member = lexicalPrivateMember(n.text, site.context);
      if (member) {
        return member;
      }
    }
    return original;
  }
  function receiver(start: number, projectedOwner: ts.Node | undefined) {
    return relevant(start, projectedOwner)[0]?.context;
  }
  return { resolve, privateBrand, receiver };
}
