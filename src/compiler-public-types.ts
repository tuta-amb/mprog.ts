import { dirname } from "node:path";
import * as ts from "typescript/ast";
import type { Program, Signature, Snapshot, Symbol as TSSymbol, Type } from "typescript/sync";
import { type Checker, ModuleKind, type ModuleResolver, SymbolFlags } from "typescript/sync";
import { META_SPECIFIER } from "./ambient.ts";

/**
 * Finite dependency evidence for a single caller snapshot. Native TS resolves
 * every type and declaration. A recursive generic *family* is visited by
 * declaration only when all its bound dependencies are inspected; each
 * concrete entry's actual arguments are still checked separately.
 */
export function publicTypeBoundary(
  program: Program,
  checker: Checker,
  resolver: ModuleResolver,
  snapshot: Snapshot,
  sources: readonly ts.SourceFile[],
): ((signature: Signature, site: ts.Node) => void) | undefined {
  const canonical = new Set<string>();
  for (const dir of new Set(sources.map((sf) => dirname(sf.fileName)))) {
    const target = resolver.resolveModuleName(META_SPECIFIER, dir, ModuleKind.ESNext, {
      snapshot,
    }).resolvedModule;
    const sf = target && program.getSourceFile(target.resolvedFileName);
    if (sf) {
      canonical.add(sf.path);
    }
  }
  // No such declaration is loaded into this checker. In particular an
  // application interface merely named Quote is not a capability.
  if (!canonical.size) {
    return;
  }

  const standard = (d: ts.Node) => program.isSourceFileDefaultLibrary(d.getSourceFile());
  const seenSymbols = new Set<number>();
  const seenTypes = new Set<number>();
  let work = 0;
  const tick = () => {
    if (++work > 30_000) {
      throw new Error(
        "Cannot certify the application-only type boundary within its declaration budget",
      );
    }
  };
  const reject = () => {
    throw new Error("A build-only type escapes in the instantiated public macro signature");
  };

  // Stock libraries cannot mention this package. If an application augments a
  // stock type, however, native dependencies can reach the augmentation
  // indirectly (e.g. Array -> ArrayIterator), not just via the root symbol.
  function augmentsLibrary(n: ts.Node): boolean {
    if (ts.isModuleDeclaration(n)) {
      return n.body ? augmentsLibrary(n.body) : false;
    }
    if (ts.isModuleBlock(n)) {
      return n.statements.some(augmentsLibrary);
    }
    if (!ts.isInterfaceDeclaration(n) && !ts.isClassDeclaration(n)) {
      return false;
    }
    const sym = n.name && checker.getSymbolAtLocation(n.name);
    return !!sym?.declarations.some(
      (d) => program.getSourceFileMetadataByPath(d.path)?.isDefaultLibrary,
    );
  }
  const augmented = sources.some(
    (sf) => !canonical.has(sf.path) && sf.statements.some(augmentsLibrary),
  );

  function bound(node: ts.Node): void {
    tick();
    if (ts.isTypeReferenceNode(node)) {
      symbol(
        checker.getSymbolAtLocation(
          ts.isQualifiedName(node.typeName) ? node.typeName.right : node.typeName,
        ),
      );
    } else if (ts.isTypeQueryNode(node)) {
      symbol(
        checker.getSymbolAtLocation(
          ts.isQualifiedName(node.exprName) ? node.exprName.right : node.exprName,
        ),
      );
      concrete(checker.getTypeFromTypeNode(node), node);
    } else if (ts.isExpressionWithTypeArguments(node) || ts.isComputedPropertyName(node)) {
      symbol(checker.getSymbolAtLocation(node.expression));
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        const target = program.getResolvedModuleFromModuleSpecifier(
          node.argument.literal,
        )?.resolvedFileName;
        const file = target && program.getSourceFile(target);
        if (file && canonical.has(file.path)) {
          reject();
        }
      }
      if (node.qualifier) {
        symbol(
          checker.getSymbolAtLocation(
            ts.isQualifiedName(node.qualifier) ? node.qualifier.right : node.qualifier,
          ),
        );
      }
    } else if (ts.isArrayTypeNode(node) || ts.isTupleTypeNode(node)) {
      const readonly =
        ts.isTypeOperatorNode(node.parent) &&
        node.parent.operator === ts.SyntaxKind.ReadonlyKeyword;
      symbol(checker.resolveName(readonly ? "ReadonlyArray" : "Array", SymbolFlags.Type));
    }
    node.forEachChild(bound);
  }

  function header(d: ts.Node): void {
    if (
      ts.isInterfaceDeclaration(d) ||
      ts.isTypeAliasDeclaration(d) ||
      ts.isTypeParameterDeclaration(d)
    ) {
      d.forEachChild(bound);
    } else if (ts.isClassDeclaration(d) || ts.isClassExpression(d)) {
      d.typeParameters?.forEach(bound);
      d.heritageClauses?.forEach(bound);
      d.members.forEach(header);
    } else if (ts.isFunctionLike(d)) {
      d.typeParameters?.forEach(bound);
      d.parameters.forEach(header);
      if (d.type) {
        bound(d.type);
      } else {
        const s = checker.getSignatureFromDeclaration(d);
        if (s) {
          concrete(checker.getReturnTypeOfSignature(s), d);
        }
      }
    } else if (
      ts.isPropertySignatureDeclaration(d) ||
      ts.isPropertyDeclaration(d) ||
      ts.isParameterDeclaration(d) ||
      ts.isVariableDeclaration(d)
    ) {
      if (ts.isComputedPropertyName(d.name)) {
        bound(d.name);
      }
      if (d.type) {
        bound(d.type);
      } else {
        concrete(checker.getTypeAtLocation(d.name), d);
      }
    }
  }
  function symbol(input: TSSymbol | undefined): void {
    if (!input) {
      return;
    }
    const s = input.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(input) : input;
    if (s.declarations.some((d) => canonical.has(d.path))) {
      reject();
    }
    if (seenSymbols.has(s.id)) {
      return;
    }
    seenSymbols.add(s.id);
    for (const ref of s.declarations) {
      const d = ref.resolve();
      if (d && (augmented || !standard(d))) {
        header(d);
      }
    }
  }
  function signature(s: Signature, site: ts.Node): void {
    for (const [i] of s.getParameters().entries()) {
      concrete(checker.getParameterType(s, i), site);
    }
    const receiver = s.getThisParameter();
    if (receiver) {
      concrete(checker.getTypeOfSymbolAtLocation(receiver, site), site);
    }
    concrete(checker.getReturnTypeOfSignature(s), site);
    const predicate = checker.getTypePredicateOfSignature(s)?.type;
    if (predicate) {
      concrete(predicate, site);
    }
  }
  function concrete(t: Type, site: ts.Node): void {
    if (seenTypes.has(t.id)) {
      return;
    }
    tick();
    if (t.isErrorType()) {
      throw new Error("Cannot certify an error-recovery type as application-only");
    }
    seenTypes.add(t.id);
    const alias = t.getAliasSymbol();
    const owner = t.getSymbol();
    symbol(alias);
    symbol(owner);
    t.getAliasTypeArguments().forEach((a) => {
      concrete(a, site);
    });
    if (t.isTypeReference()) {
      checker.getTypeArguments(t).forEach((a) => {
        concrete(a, site);
      });
    }
    if (t.isIntrinsicType() || t.isLiteralType() || t.isUniqueESSymbolType()) {
      return;
    }
    if (t.isUnionType() || t.isIntersectionType()) {
      t.getTypes().forEach((a) => {
        concrete(a, site);
      });
      return;
    }
    if (t.isTypeParameter()) {
      const constraint = t.getConstraint();
      if (constraint) {
        concrete(constraint, site);
      }
      return;
    }
    // With the actual arguments checked, the finite bound declarations above
    // prove this family's dependencies for every substitution, even when its
    // next native instantiation would have a new ID forever.
    if (
      alias ||
      owner?.declarations.some(
        (d) =>
          d.kind === ts.SyntaxKind.InterfaceDeclaration ||
          d.kind === ts.SyntaxKind.ClassDeclaration,
      )
    ) {
      return;
    }
    if (!t.isObjectType()) {
      throw new Error(
        "Cannot certify this public application's inferred type; use a nameable type",
      );
    }
    for (const p of checker.getPropertiesOfType(t)) {
      symbol(p);
      // Native enumeration returns instantiated members, including computed
      // symbol keys that cannot be looked up by their escaped display names.
      // Read that exact symbol rather than guessing another property key.
      concrete(checker.getTypeOfSymbol(p), site);
    }
    t.getConstructSignatures().forEach((s) => {
      signature(s, site);
    });
    t.getCallSignatures().forEach((s) => {
      signature(s, site);
    });
    for (const index of t.getIndexInfos()) {
      concrete(index.keyType, site);
      concrete(index.valueType, site);
    }
  }
  return signature;
}
