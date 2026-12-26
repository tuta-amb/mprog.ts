import { isAbsolute, win32 } from "node:path";
import * as ast from "typescript/ast";
import {
  type Checker,
  ObjectFlags,
  type Signature,
  SignatureKind,
  SymbolFlags,
  type Type,
  TypeFlags,
} from "typescript/sync";

/**
 * Native assignability decides compatibility. These extra checks are solely
 * about declaration identity: even two mutually assignable interfaces with
 * the same spelling may belong to different modules. Named types must come
 * back as themselves. For rebuilt anonymous records and callables, follow the
 * checker's own member/signature types to their bound leaves. Opaque or
 * unbounded reconstructions must use a nameable type, never a guessed clone.
 */
export function retainsTypeIdentity(checker: Checker, wanted: Type, printed: Type, site: ast.Node) {
  return checkTypeBindings(checker, wanted, printed, site);
}

/** The origin is a known marked function declaration; its ambient copy has a
 * function type, not that original value symbol. Its callable ABI still must
 * retain all free declarations, its generic parameters and their bounds. */
export function retainsCallableIdentity(
  checker: Checker,
  wanted: Type,
  printed: Type,
  site: ast.Node,
) {
  return checkTypeBindings(checker, wanted, printed, site, { callableRoot: true });
}

export type ConstructionRole = "payload" | "inference" | "callee";

/** Only an actual, closed type-alias RHS whose native Type is the named
 * anonymous record/callable/compound type may lose its root alias at quote construction. This is
 * deliberately separate from the public result/splice identity rules. */
export function retainsConstructionIdentity(
  checker: Checker,
  wanted: Type,
  printed: Type,
  site: ast.Node,
  role: ConstructionRole = "payload",
) {
  const alias = wanted.getAliasSymbol();
  const handle = alias?.declarations.length === 1 ? alias.declarations[0] : undefined;
  const declaration = handle?.resolve();
  const transparent = !!(
    declaration &&
    ast.isTypeAliasDeclaration(declaration) &&
    !declaration.typeParameters?.length &&
    (ast.isTypeLiteralNode(declaration.type) ||
      ast.isFunctionTypeNode(declaration.type) ||
      ast.isUnionTypeNode(declaration.type) ||
      ast.isIntersectionTypeNode(declaration.type)) &&
    checker.getTypeFromTypeNode(declaration.type).id === wanted.id &&
    !printed.getAliasSymbol()
  );
  return checkTypeBindings(checker, wanted, printed, site, {
    callableRoot: role === "callee",
    transparentRoot: transparent,
    construction: role,
  });
}

function checkTypeBindings(
  checker: Checker,
  wanted: Type,
  printed: Type,
  site: ast.Node,
  {
    callableRoot,
    transparentRoot,
    construction,
  }: {
    callableRoot?: boolean;
    transparentRoot?: boolean;
    construction?: ConstructionRole;
  } = {},
) {
  let remaining = 256;
  const binders = new Map<number, number>();
  function list(left: readonly Type[], right: readonly Type[]): boolean {
    return left.length === right.length && left.every((t, i) => same(t, right[i]));
  }
  function optional(left: Type | undefined, right: Type | undefined): boolean {
    return left && right ? same(left, right) : left === right;
  }
  function parameters(sig: Signature): Type[] {
    return [sig.getThisParameter(), ...sig.getParameters()].flatMap((s) =>
      s ? [checker.getTypeOfSymbolAtLocation(s, site)] : [],
    );
  }
  function signature(a: Signature, b: Signature): boolean {
    const left = a.getTypeParameters();
    const right = b.getTypeParameters();
    if (left.length !== right.length || !!a.getThisParameter() !== !!b.getThisParameter()) {
      return false;
    }
    // Function-local binders are allowed to be different declarations. Only
    // their paired lexical positions may vary; free type names must not.
    const previous = left.map((p) => binders.get(p.id));
    for (const [i, param] of left.entries()) {
      binders.set(param.id, right[i].id);
    }
    try {
      const ta = checker.getTypePredicateOfSignature(a);
      const tb = checker.getTypePredicateOfSignature(b);
      const shape = (s: Signature) =>
        s
          .getParameters()
          .map((p) => {
            const d = p.declarations.find((h) => h.kind === ast.SyntaxKind.Parameter)?.resolve();
            if (!d || !ast.isParameterDeclaration(d)) {
              return "required";
            }
            if (d.dotDotDotToken) {
              return "rest";
            }
            return d.questionToken || d.initializer ? "optional" : "required";
          })
          .join(",");
      return (
        left.every(
          (p, i) =>
            optional(p.getConstraint(), right[i].getConstraint()) &&
            optional(p.getDefault(), right[i].getDefault()),
        ) &&
        shape(a) === shape(b) &&
        ta?.kind === tb?.kind &&
        ta?.parameterIndex === tb?.parameterIndex &&
        optional(ta?.type, tb?.type) &&
        list(parameters(a), parameters(b)) &&
        same(checker.getReturnTypeOfSignature(a), checker.getReturnTypeOfSignature(b))
      );
    } finally {
      for (const [i, p] of left.entries()) {
        const old = previous[i];
        if (old === undefined) {
          binders.delete(p.id);
        } else {
          binders.set(p.id, old);
        }
      }
    }
  }
  function anonymous(type: Type) {
    if (!type.isObjectType() || !(type.objectFlags & ObjectFlags.Anonymous)) {
      return false;
    }
    const declarations = type.getSymbol()?.declarations;
    return (
      declarations?.length &&
      declarations.every((d) => {
        if (
          d.kind === ast.SyntaxKind.TypeLiteral ||
          d.kind === ast.SyntaxKind.FunctionType ||
          d.kind === ast.SyntaxKind.ConstructorType ||
          d.kind === ast.SyntaxKind.ObjectLiteralExpression
        ) {
          return true;
        }
        // A lambda inside this actual call or array construction has no
        // external declaration to rebind. Check its native signature below; a same-shaped
        // function or method from a different scope is not an inline lambda.
        if (
          (ast.isCallExpression(site) ||
            (construction === "inference" && ast.isArrayLiteralExpression(site))) &&
          (d.kind === ast.SyntaxKind.ArrowFunction || d.kind === ast.SyntaxKind.FunctionExpression)
        ) {
          for (let node: ast.Node | undefined = d.resolve(); node; node = node.parent) {
            if (node === site) {
              return true;
            }
          }
        }
        return false;
      })
    );
  }
  // Check only callables declared *inside* this particular anonymous record.
  // Native method parameters are bivariant; a function-valued property is
  // not interchangeable with one, even when both signatures print alike.
  function ownCallable(member: Type, owner: Type): "method" | "field" | undefined {
    const container = owner.getSymbol()?.declarations;
    let kind: "method" | "field" | undefined;
    for (const handle of member.getSymbol()?.declarations ?? []) {
      const node = handle.resolve();
      if (!node) {
        return;
      }
      const method = ast.isMethodDeclaration(node) || ast.isMethodSignatureDeclaration(node);
      const item = method ? node : node.parent;
      if (
        !method &&
        !(
          (ast.isArrowFunction(node) || ast.isFunctionExpression(node)) &&
          ast.isPropertyAssignment(item) &&
          item.initializer === node
        ) &&
        !(
          ast.isFunctionTypeNode(node) &&
          ast.isPropertySignatureDeclaration(item) &&
          item.type === node
        )
      ) {
        return;
      }
      if (
        !(ast.isObjectLiteralExpression(item.parent) || ast.isTypeLiteralNode(item.parent)) ||
        !container?.some((c) => c.resolve() === item.parent)
      ) {
        return;
      }
      const current = method ? "method" : "field";
      if (kind && current !== kind) {
        return;
      }
      kind = current;
    }
    return kind;
  }
  function same(a: Type, b: Type, containers?: readonly [Type, Type]): boolean {
    if (a.isErrorType() || b.isErrorType()) {
      return false;
    }
    const paired = binders.get(a.id);
    if (paired !== undefined) {
      return paired === b.id;
    }
    if (a.id === b.id) {
      return true;
    }
    // A type position denotes the regular literal. Native inference may retain
    // its fresh counterpart at the root; the result seal handles widening.
    if (
      a === wanted &&
      b === printed &&
      a.isLiteralType() &&
      b.isLiteralType() &&
      a.getRegularType()?.id === b.id
    ) {
      return true;
    }
    if (
      --remaining < 0 ||
      a.flags !== b.flags ||
      (!binders.size && (!checker.isTypeAssignableTo(a, b) || !checker.isTypeAssignableTo(b, a)))
    ) {
      return false;
    }
    const leftAlias = a.getAliasSymbol();
    const rightAlias = b.getAliasSymbol();
    // TS infers a distinct intrinsic never for [] and spells its element
    // as ordinary never in a type annotation. Only a checked construction
    // witness may bridge the two: either below a still-verified enclosing
    // type, or for a parameter/type argument of an observed native inference.
    // The direct payload, public result and never-call flow are not such an observation.
    if (
      construction &&
      (construction === "inference" || (a.id !== wanted.id && b.id !== printed.id)) &&
      a.flags === TypeFlags.Never &&
      !leftAlias &&
      !rightAlias &&
      !a.getSymbol() &&
      !b.getSymbol()
    ) {
      const bottom = checker.getNeverType();
      // The annotation must actually bind canonical never: two different
      // internal bottom variants are not evidence for each other.
      return (
        b.id === bottom.id &&
        checker.isTypeAssignableTo(a, bottom) &&
        checker.isTypeAssignableTo(bottom, a)
      );
    }
    if ((leftAlias || rightAlias) && !(transparentRoot && a === wanted && b === printed)) {
      return (
        !!leftAlias &&
        leftAlias.id === rightAlias?.id &&
        list(a.getAliasTypeArguments(), b.getAliasTypeArguments())
      );
    }
    if (a.isTypeReference() && b.isTypeReference()) {
      return (
        a.getTarget().id === b.getTarget().id &&
        list(checker.getTypeArguments(a), checker.getTypeArguments(b))
      );
    }
    if (
      (a.isUnionType() && b.isUnionType()) ||
      (a.isIntersectionType() && b.isIntersectionType())
    ) {
      return list(a.getTypes(), b.getTypes());
    }
    if (!(callableRoot && a === wanted && b === printed) && (!anonymous(a) || !anonymous(b))) {
      const member = containers && ownCallable(a, containers[0]);
      if (!member || !containers || member !== ownCallable(b, containers[1])) {
        return false;
      }
    }
    const members = checker.getPropertiesOfType(a);
    if (
      members.length !== checker.getPropertiesOfType(b).length ||
      !members.every((s) => {
        const l = checker.getTypeOfPropertyOfType(a, s.name);
        const r = checker.getTypeOfPropertyOfType(b, s.name);
        return !!l && !!r && same(l, r, [a, b]);
      })
    ) {
      return false;
    }
    const indexes = checker.getIndexInfosOfType(a);
    const other = checker.getIndexInfosOfType(b);
    if (
      indexes.length !== other.length ||
      !indexes.every(
        (info, i) =>
          same(info.keyType, other[i].keyType) && same(info.valueType, other[i].valueType),
      )
    ) {
      return false;
    }
    return [SignatureKind.Call, SignatureKind.Construct].every((kind) => {
      const left = checker.getSignaturesOfType(a, kind);
      const right = checker.getSignaturesOfType(b, kind);
      return left.length === right.length && left.every((s, i) => signature(s, right[i]));
    });
  }
  return same(wanted, printed);
}

/** A native node builder may legitimately name a supplemental declaration
 * while the author projection is open. That module will not exist in the
 * ordinary application, nor can a machine-absolute import travel in its ABI. */
export function portableTypeRecipe(node: ast.Node): boolean {
  function forbidden(n: ast.Node): true | undefined {
    if (
      ast.isImportTypeNode(n) &&
      ast.isLiteralTypeNode(n.argument) &&
      ast.isStringLiteral(n.argument.literal)
    ) {
      const path = n.argument.literal.text;
      if (
        /\.tmacro(?:\.ts)?$/u.test(path) ||
        path === "mprog.ts/meta" ||
        path.startsWith("file:") ||
        isAbsolute(path) ||
        win32.isAbsolute(path)
      ) {
        return true;
      }
    }
    return n.forEachChild(forbidden);
  }
  return !forbidden(node);
}

function entity(n: ast.Expression): string | undefined {
  if (ast.isIdentifier(n)) {
    return n.getText();
  }
  if (n.kind === ast.SyntaxKind.ThisKeyword) {
    return "this";
  }
  if (ast.isPropertyAccessExpression(n) && !n.questionDotToken && ast.isIdentifier(n.name)) {
    const base = entity(n.expression);
    return base && `${base}.${n.name.getText()}`;
  }
}

/** Inferred method types in particular need their native declaration (and its
 * receiver/variance), not a newly printed function type. A value query on a
 * real qualified name is erased; it never evaluates a property or argument. */
export function callerTypeSource(
  checker: Checker,
  result: Type,
  call: ast.CallExpression,
): { text: string; node: ast.TypeNode | ast.Expression; query: boolean } | undefined {
  for (const arg of call.typeArguments ?? []) {
    if (checker.getTypeFromTypeNode(arg).id === result.id) {
      return { text: arg.getText(), node: arg, query: false };
    }
  }
  if (result.isObjectType() || result.isUniqueESSymbolType()) {
    for (const arg of call.arguments) {
      const path = entity(arg);
      if (path && checker.getTypeAtLocation(arg).id === result.id) {
        return { text: `typeof ${path}`, node: arg, query: true };
      }
    }
  }
}

function objectOrigin(checker: Checker, result: Type, call: ast.CallExpression) {
  // Even through higher-order calls, an inferred object can still have a
  // genuine, nameable value declaration. Reuse it instead of reconstructing
  // an anonymous signature (e.g. expanding a tuple-rest parameter by hand).
  const value = result.getSymbol()?.valueDeclaration?.resolve();
  if (!value || !ast.isExpression(value)) {
    return;
  }
  const owner = value.parent;
  if (
    !ast.isVariableDeclaration(owner) ||
    owner.initializer !== value ||
    !ast.isIdentifier(owner.name)
  ) {
    return;
  }
  const source = checker.getSymbolAtLocation(owner.name);
  if (!source) {
    return;
  }
  let name = checker.symbolToEntityName(source, SymbolFlags.Value, call);
  if (!name) {
    return;
  }
  const members: string[] = [];
  while (ast.isQualifiedName(name)) {
    members.push(name.right.text);
    name = name.left;
  }
  members.reverse();
  let visible = checker.resolveName(name.text, SymbolFlags.Value | SymbolFlags.Alias, call);
  for (const member of members) {
    if (!visible) {
      return;
    }
    visible = checker.getPropertyOfType(checker.getTypeOfSymbolAtLocation(visible, call), member);
  }
  const bound =
    visible && (visible.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(visible) : visible);
  if (
    bound &&
    bound.id === source.id &&
    checker.getTypeOfSymbolAtLocation(bound, call).id === result.id
  ) {
    return `typeof ${[name.text, ...members].join(".")}`;
  }
}

/** An ordinary, nongeneric factory can publicly name its return even when
 * its backing value is private. ReturnType must be the caller's native
 * utility, not a shadow; an overloaded or instantiated call is not evidence. */
function factoryReturn(
  checker: Checker,
  result: Type,
  call: ast.CallExpression,
  marked: (candidate: ast.CallExpression) => boolean,
) {
  for (let arg of call.arguments) {
    while (ast.isParenthesizedExpression(arg)) {
      arg = arg.expression;
    }
    if (!ast.isCallExpression(arg) || arg.questionDotToken || marked(arg)) {
      continue;
    }
    const name = entity(arg.expression);
    if (!name || checker.getTypeAtLocation(arg).id !== result.id) {
      continue;
    }
    const signatures = checker.getSignaturesOfType(
      checker.getTypeAtLocation(arg.expression),
      SignatureKind.Call,
    );
    const [signature] = signatures;
    if (
      signatures.length !== 1 ||
      signature.getTypeParameters().length ||
      checker.isUnknownSignature(signature) ||
      checker.getResolvedSignature(arg).id !== signature.id ||
      checker.getReturnTypeOfSignature(signature).id !== result.id
    ) {
      continue;
    }
    const utility = checker.resolveName("ReturnType", SymbolFlags.Type);
    if (utility && checker.resolveName("ReturnType", SymbolFlags.Type, call)?.id === utility.id) {
      return `ReturnType<typeof ${name}>`;
    }
  }
}

export function callerResultType(
  checker: Checker,
  result: Type,
  call: ast.CallExpression,
  marked: (candidate: ast.CallExpression) => boolean,
) {
  const direct = callerTypeSource(checker, result, call);
  if (direct) {
    return { text: direct.text, exact: false };
  }
  if (!result.isObjectType()) {
    return;
  }
  const text = objectOrigin(checker, result, call) ?? factoryReturn(checker, result, call, marked);
  return text ? { text, exact: true } : undefined;
}
