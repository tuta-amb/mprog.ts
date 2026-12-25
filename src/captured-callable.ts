/** Evidence for the one non-identical callable selection that a direct
 * syntax formal can justify. No member access, overload or inferred generic
 * selection can be certified by a singleton's return compatibility. */
import * as ast from "typescript/ast";
import { type Checker, type Signature, SignatureKind, type Type, TypeFlags } from "typescript/sync";
import { retainsConstructionIdentity, retainsTypeIdentity } from "./compiler-result.ts";
import type { BuilderId } from "./host-calls.ts";
import type { HostAuthorPeer, HostSource } from "./host-project.ts";

export interface CapturedFormal extends BuilderId {
  readonly index: number;
  readonly discarded: boolean;
}

export function unwrap(expression: ast.Expression): ast.Expression {
  let value = expression;
  while (ast.isParenthesizedExpression(value)) {
    value = value.expression;
  }
  return value;
}

export function discardedCall(checker: Checker, call: ast.CallExpression) {
  let node: ast.Expression = call;
  while (ast.isParenthesizedExpression(node.parent)) {
    node = node.parent;
  }
  const parent = node.parent;
  return (
    ast.isVoidExpression(parent) &&
    parent.expression === node &&
    checker.getTypeAtLocation(parent).id === checker.getUndefinedType().id
  );
}

export function concreteSignature(checker: Checker, type: Type): Signature | undefined {
  if (
    !type.isObjectType() ||
    type.isUnionType() ||
    type.isIntersectionType() ||
    type.isErrorType()
  ) {
    return;
  }
  const calls = checker.getSignaturesOfType(type, SignatureKind.Call);
  const sig = calls.length === 1 ? calls[0] : undefined;
  const declaration = sig?.declaration?.resolve();
  if (
    !sig ||
    !declaration ||
    !ast.isFunctionLike(declaration) ||
    declaration.typeParameters?.length ||
    sig.getTypeParameters().length ||
    sig.getTypeArguments().length ||
    checker.isUnknownSignature(sig) ||
    checker.getTypePredicateOfSignature(sig) ||
    checker.getReturnTypeOfSignature(sig).isErrorType()
  ) {
    return;
  }
  return sig;
}

export function sameInputs(checker: Checker, actual: Signature, formal: Signature, site: ast.Node) {
  const same = (a: Type, b: Type) => retainsTypeIdentity(checker, a, b, site);
  const receiver = actual.getThisParameter();
  const expected = formal.getThisParameter();
  if (
    receiver && expected
      ? !same(
          checker.getTypeOfSymbolAtLocation(receiver, site),
          checker.getTypeOfSymbolAtLocation(expected, site),
        )
      : receiver !== expected
  ) {
    return false;
  }
  const left = actual.getParameters();
  const right = formal.getParameters();
  return (
    actual.hasRestParameter === formal.hasRestParameter &&
    left.length === right.length &&
    left.every((p, i) => {
      const a = p.declarations[0]?.resolve();
      const b = right[i].declarations[0]?.resolve();
      return (
        !!a &&
        !!b &&
        ast.isParameterDeclaration(a) &&
        ast.isParameterDeclaration(b) &&
        !!a.dotDotDotToken === !!b.dotDotDotToken &&
        checker.isOptionalParameter(a) === checker.isOptionalParameter(b) &&
        same(
          checker.getTypeOfSymbolAtLocation(p, site),
          checker.getTypeOfSymbolAtLocation(right[i], site),
        ) &&
        same(checker.getParameterType(actual, i), checker.getParameterType(formal, i))
      );
    })
  );
}

/** An empty array expression can infer a native noncanonical Never leaf.
 * Only a genuine inline callable's simple array return may use the existing
 * construction proof for that leaf. Never promote a tuple to an array, or
 * relax a callable's parameters, nominal identity or other exposed members. */
export function sameInferredEmptyReturn(
  checker: Checker,
  actual: Type,
  printed: Type,
  site: ast.Node,
) {
  const a = concreteSignature(checker, actual);
  const b = concreteSignature(checker, printed);
  if (
    !a ||
    !b ||
    actual.getAliasSymbol() ||
    printed.getAliasSymbol() ||
    checker.getPropertiesOfType(actual).length ||
    checker.getPropertiesOfType(printed).length ||
    checker.getIndexInfosOfType(actual).length ||
    checker.getIndexInfosOfType(printed).length ||
    checker.getSignaturesOfType(actual, SignatureKind.Construct).length ||
    checker.getSignaturesOfType(printed, SignatureKind.Construct).length
  ) {
    return false;
  }
  const left = checker.getReturnTypeOfSignature(a);
  const right = checker.getReturnTypeOfSignature(b);
  if (
    !left.isTypeReference() ||
    !right.isTypeReference() ||
    !checker.isArrayType(left) ||
    !checker.isArrayType(right) ||
    left.getAliasSymbol() ||
    right.getAliasSymbol() ||
    left.getTarget().id !== right.getTarget().id
  ) {
    return false;
  }
  const element = checker.getTypeArguments(left)[0];
  const bottom = checker.getNeverType();
  return (
    element?.flags === TypeFlags.Never &&
    element.id !== bottom.id &&
    checker.getTypeArguments(right)[0]?.id === bottom.id &&
    sameInputs(checker, a, b, site) &&
    retainsConstructionIdentity(checker, actual, printed, site, "callee")
  );
}

export function directSelection(checker: Checker, call: ast.CallExpression) {
  if (ast.isCallChain(call)) {
    return;
  }
  const sig = concreteSignature(checker, checker.getTypeAtLocation(call.expression));
  const selected = checker.getResolvedSignature(call);
  if (
    sig &&
    sig.id === selected.id &&
    !checker.getTypeArgumentsForResolvedSignature(selected).length
  ) {
    return sig;
  }
}

/** Authenticate the driver-owned expression-hole call and the formal it
 * reads in both native author snapshots. The host may subsequently replace
 * this binding, so the emitted token needs separate origin proof. */
export function capturedFormal(
  project: Pick<HostAuthorPeer, "checker" | "program" | "meta">,
  unit: HostSource,
  node: ast.Node,
  move: (pos: number) => number,
): CapturedFormal | undefined {
  const c = project.checker;
  if (!ast.isCallExpression(node)) {
    return;
  }
  const hole = unwrap(node.expression);
  if (
    !ast.isCallExpression(hole) ||
    hole.arguments.length !== 1 ||
    ![...unit.projection.holeSites.values()].some((pos) => move(pos) === hole.getStart()) ||
    !directSelection(c, node)
  ) {
    return;
  }
  const resolved = c.getResolvedSignature(hole);
  const helper = resolved.declaration?.resolve();
  const ref = unwrap(hole.arguments[0]);
  if (
    !ast.isIdentifier(ref) ||
    c.isUnknownSignature(resolved) ||
    !helper ||
    !ast.isFunctionDeclaration(helper) ||
    helper.getSourceFile() !== node.getSourceFile() ||
    helper.getStart() < move(unit.projection.implementationEnd)
  ) {
    return;
  }
  const symbol = c.getSymbolAtLocation(ref);
  const param = symbol?.declarations.length === 1 && symbol.declarations[0].resolve();
  if (
    !param ||
    !ast.isParameterDeclaration(param) ||
    !param.type ||
    !ast.isFunctionDeclaration(param.parent) ||
    !param.parent.name
  ) {
    return;
  }
  // Reacquire the builder's exported value from this exact supplement in
  // each checker. A configured builder can merge with its mapper-generated
  // type companion. Only the original function owns the value declaration.
  const owner = param.parent;
  const file = project.program.getSourceFile(unit.path);
  if (
    !file ||
    file.fileName !== unit.path ||
    (file.canonicalSourceFileName && file.canonicalSourceFileName !== unit.bridge) ||
    owner.parent !== file ||
    node.getSourceFile() !== file ||
    !owner.body ||
    !owner.getModifiers()?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword) ||
    owner.getStart() >= move(unit.projection.implementationEnd)
  ) {
    return;
  }
  const name = param.parent.name;
  const module = c.getSymbolAtLocation(file);
  const exported = module && c.getExportsOfModule(module).find((s) => s.name === name.text);
  if (
    exported?.valueDeclaration?.resolve() !== owner ||
    c.getSymbolAtLocation(name)?.valueDeclaration?.resolve() !== owner
  ) {
    return;
  }
  const index = param.parent.parameters.indexOf(param);
  const quote = c.getTypeFromTypeNode(param.type);
  const meta = c.getSymbolOfSourceFile(project.meta.fileName);
  const canonical = meta && c.getExportsOfModule(meta).find((s) => s.name === "Quote");
  if (
    index < 0 ||
    !canonical ||
    !quote.isTypeReference() ||
    quote.getTarget().getSymbol()?.id !== canonical.id
  ) {
    return;
  }
  const args = c.getTypeArguments(quote);
  const inferred = c.getTypeArgumentsForResolvedSignature(resolved);
  if (
    args.length !== 1 ||
    inferred.length !== 1 ||
    args[0].id !== inferred[0].id ||
    args[0].id !== c.getTypeAtLocation(hole).id
  ) {
    return;
  }
  return { file: unit.key, name: name.text, index, discarded: discardedCall(c, node) };
}
