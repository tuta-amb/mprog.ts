/** Re-check only facts that relocation can change. TypeScript supplies actual
 * declarations, overloads and inferred types; a spelling is never a binding. */
import * as ts from "typescript/ast";
import {
  type Checker,
  type Symbol as NativeSymbol,
  ObjectFlags,
  type Signature,
  SignatureKind,
  SymbolFlags,
  type Type,
  TypeFlags,
  TypeFormatFlags,
} from "typescript/sync";
import { concreteSignature } from "./captured-callable.ts";
import { lexicalPrivateMember, receiverOwner } from "./lexical-owner.ts";

export type Atom = string | { readonly relative: number; readonly kind: ts.SyntaxKind };
type Anchor = (declaration: ts.Node) => Atom;
type Slot = readonly [kind: "alias argument slot" | "target argument slot", index: string];
export type CaptureFacts = {
  label: string;
  atoms: Atom[];
  unavailable?: true;
  /** Native callable owners that were local to the original query capture. */
  queryLocal?: readonly Atom[];
  /** Only a native primitive property may widen to its intrinsic scalar base. */
  scalarBase?: readonly string[];
};

export class UnprovedCaptureType extends Error {}

/** A missing native observation may be held or discarded, never certified
 * by observing the same failure again. Preserve unrelated compiler errors. */
function latentFacts(label: string, observe: () => Atom[] | undefined): CaptureFacts {
  try {
    const atoms = observe();
    if (atoms) {
      return { label, atoms };
    }
  } catch (error) {
    if (!(error instanceof UnprovedCaptureType)) {
      throw error;
    }
  }
  return { label, atoms: [], unavailable: true };
}

function symbolFacts(symbol: NativeSymbol | undefined, anchor: Anchor): Atom[] {
  if (!symbol) {
    return ["unresolved"];
  }
  const declarations = symbol.declarations;
  if (declarations.length === 0) {
    // Includes the native declarationless undefined/globalThis and arguments.
    // Any authored shadow has an actual declaration and therefore differs.
    return ["intrinsic", symbol.name, String(symbol.flags)];
  }
  return declarations.flatMap((handle) => {
    const declaration = handle.resolve();
    if (!declaration) {
      throw new UnprovedCaptureType(
        "Could not resolve a captured declaration in the current TypeScript snapshot",
      );
    }
    return [anchor(declaration)];
  });
}

/** Authenticate the finite defining equations, not an approximation of their
 * values. Native bindings provide every constructor and formal slot. Unknown
 * type-level computations cannot be closed merely because a name recurs. */
function constructorEquation(
  root: NativeSymbol,
  checker: Checker,
  anchor: Anchor,
): Atom[] | undefined {
  const defined = new Set<NativeSymbol>();
  const facts: Atom[] = [];
  let recursive = false;
  function definition(s: NativeSymbol): boolean {
    if (defined.has(s)) {
      return true;
    }
    const d = s.declarations.length === 1 && s.declarations[0].resolve();
    if (!d || !ts.isTypeAliasDeclaration(d)) {
      return false;
    }
    defined.add(s);
    const params = checker.getSymbolAtLocation(d.typeParameters?.map((p) => p.name) ?? []);
    facts.push("definition", anchor(d), d.type.getText());
    function closed(n: ts.TypeNode): boolean {
      if (ts.isTypeReferenceNode(n)) {
        const binding = checker.getSymbolAtLocation(n.typeName);
        if (!binding) {
          return false;
        }
        const slot = params.indexOf(binding);
        if (slot >= 0) {
          facts.push("parameter", String(slot));
          return !n.typeArguments?.length;
        }
        const target =
          binding.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(binding) : binding;
        const declaration = target.declarations.length === 1 && target.declarations[0].resolve();
        const args = n.typeArguments ?? [];
        if (
          !declaration ||
          !ts.isTypeAliasDeclaration(declaration) ||
          args.length !== (declaration.typeParameters?.length ?? 0)
        ) {
          return false;
        }
        recursive ||= target === root;
        facts.push("application", anchor(declaration));
        return args.every(closed) && definition(target);
      }
      if (ts.isTupleTypeNode(n)) {
        return n.elements.every(closed);
      }
      if (ts.isUnionTypeNode(n) || ts.isIntersectionTypeNode(n)) {
        return n.types.every(closed);
      }
      if (ts.isArrayTypeNode(n)) {
        return closed(n.elementType);
      }
      if (
        ts.isParenthesizedTypeNode(n) ||
        ts.isOptionalTypeNode(n) ||
        ts.isRestTypeNode(n) ||
        ts.isNamedTupleMember(n) ||
        (ts.isTypeOperatorNode(n) && n.operator === ts.SyntaxKind.ReadonlyKeyword)
      ) {
        return closed(n.type);
      }
      if (ts.isTypeLiteralNode(n)) {
        return n.members.every(
          (m) =>
            ts.isPropertySignatureDeclaration(m) &&
            !ts.isComputedPropertyName(m.name) &&
            !!m.type &&
            closed(m.type),
        );
      }
      return ts.isKeywordTypeNode(n) || ts.isLiteralTypeNode(n);
    }
    return closed(d.type);
  }
  return definition(root) && recursive ? facts : undefined;
}

function unprovedCycle(d: ts.TypeAliasDeclaration): never {
  const sf = d.getSourceFile();
  const at = sf.getLineAndCharacterOfPosition(d.name.getStart());
  throw new UnprovedCaptureType(
    `${sf.fileName}:${at.line + 1}:${at.character + 1}: Cannot certify the recursively expanding native type '${d.name.text}' within its observation bound.`,
  );
}

/** Native displays distinguish instantiations; record actual declarations and
 * substitutions as well. Never unfold an infinite polymorphic tuple as if it
 * were a disk-full of distinct authored argument lists. */
export function typeFacts(
  type: Type,
  checker: Checker,
  anchor: Anchor,
  extra?: (type: Type, selected: boolean, read: (type: Type) => Atom[]) => Atom[],
): Atom[] {
  const seen = new Set<Type>();
  const expanded = new Map<NativeSymbol, number>();
  const equations = new Map<NativeSymbol, Atom[] | undefined>();
  // A depth limit alone misses branching substitutions (e.g. Pair<T,T>).
  // Charge visited nodes only inside a repeated, as-yet unproven projection.
  let frontier: { readonly owner: ts.TypeAliasDeclaration; remaining: number } | undefined;
  function visit(t: Type, selected = false): Atom[] {
    if (seen.has(t)) {
      if (selected) {
        // A repeated native named alias already has its constructor and
        // arguments authenticated by the enclosing visit. An anonymous
        // cycle has no such durable owner and cannot certify itself.
        const alias = t.getAliasSymbol();
        if (!alias?.declarations.length) {
          throw new UnprovedCaptureType("Cannot certify a recursive selected native type");
        }
        return ["recursive", "alias", ...symbolFacts(alias, anchor)];
      }
      return ["recursive"];
    }
    const parent = frontier;
    if (frontier && --frontier.remaining < 0) {
      unprovedCycle(frontier.owner);
    }
    const alias = t.getAliasSymbol();
    const depth = (alias && expanded.get(alias)) ?? 0;
    let equation: Atom[] | undefined;
    if (alias && depth && alias.declarations.length === 1) {
      const d = alias.declarations[0].resolve();
      if (d && ts.isTypeAliasDeclaration(d)) {
        if (!equations.has(alias)) {
          equations.set(alias, constructorEquation(alias, checker, anchor));
        }
        equation = equations.get(alias);
        if (!equation) {
          frontier ??= { owner: d, remaining: 256 };
          if (depth >= 16) {
            unprovedCycle(d);
          }
        }
      }
    }
    const atoms: Atom[] = [
      String(t.flags),
      checker.typeToString(t, undefined, TypeFormatFlags.NoTruncation),
    ];
    if (alias) {
      atoms.push("alias", ...symbolFacts(alias, anchor));
    }
    const symbol = t.getSymbol();
    if (symbol) {
      atoms.push("symbol", ...symbolFacts(symbol, anchor));
    }
    seen.add(t);
    const additional = extra?.(t, selected, (member) => visit(member, true));
    if (additional?.length) {
      atoms.push("selected member binders", ...additional);
    }
    const args = t.getAliasTypeArguments();
    const supplied = args.map((a) => visit(a, selected));
    for (const proof of supplied) {
      atoms.push("(", ...proof, ")");
    }
    if (equation) {
      atoms.push("recursive constructor", ...equation);
    } else if (t.isTypeReference() || t.isUnionType() || t.isIntersectionType()) {
      const targets = t.isTypeReference() ? checker.getTypeArguments(t) : t.getTypes();
      // References are local to this one parent. The first full proof owns
      // its slot even when another snapshot interns equivalent types differently.
      const byProof = new Map<string, Slot>();
      const byType = new Map<Type, Slot>();
      const remember = (value: Type, proof: Atom[], first: Slot) => {
        const key = JSON.stringify(proof);
        const previous = byProof.get(key);
        const slot = previous ?? first;
        byProof.set(key, slot);
        byType.set(value, slot);
        return previous;
      };
      for (const [i, proof] of supplied.entries()) {
        remember(args[i], proof, ["alias argument slot", String(i)]);
      }
      for (const [i, a] of targets.entries()) {
        const known = byType.get(a);
        if (known) {
          atoms.push(...known);
          continue;
        }
        let proof: Atom[];
        if (!alias) {
          proof = visit(a, selected);
        } else {
          expanded.set(alias, depth + 1);
          proof = visit(a, selected);
          if (depth) {
            expanded.set(alias, depth);
          } else {
            expanded.delete(alias);
          }
        }
        // A single projection with no supplied arguments has nothing to share.
        const slot =
          byProof.size || i + 1 < targets.length
            ? remember(a, proof, ["target argument slot", String(i)])
            : undefined;
        if (slot) {
          atoms.push(...slot);
        } else {
          atoms.push("(", ...proof, ")");
        }
      }
    }
    seen.delete(t);
    frontier = parent;
    return atoms;
  }
  return visit(type);
}

/** Same native return and inferred predicate facts for declarations and for
 * a function literal that travels as part of a larger syntax capture. */
export function signatureResultFacts(
  signature: Signature,
  checker: Checker,
  anchor: Anchor,
  read = (type: Type) => typeFacts(type, checker, anchor),
): Atom[] {
  const predicate = checker.getTypePredicateOfSignature(signature);
  const atoms = read(checker.getReturnTypeOfSignature(signature));
  if (predicate) {
    atoms.push("predicate", String(predicate.kind), String(predicate.parameterIndex));
    if (predicate.type) {
      atoms.push(...read(predicate.type));
    }
  }
  return atoms;
}

function isLiteralName(n: ts.Identifier) {
  const p = n.parent;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === n) ||
    (ts.isQualifiedName(p) && p.right === n) ||
    (ts.isMetaProperty(p) && p.name === n) ||
    (ts.isBindingElement(p) && p.propertyName === n) ||
    ((ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) &&
      p.label === n) ||
    ((ts.isPropertyAssignment(p) ||
      ts.isPropertySignatureDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isMethodSignatureDeclaration(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p) ||
      ts.isEnumMember(p)) &&
      p.name === n)
  );
}

function suspensionOwner(n: ts.Node) {
  for (let child = n; child.parent; child = child.parent) {
    const parent = child.parent;
    if (ts.isFunctionLike(parent) && "body" in parent && child === parent.body) {
      return parent;
    }
  }
}

/** The initializer's literal type alone says nothing about the inferred
 * property: `{n:1}` may have had a native writable number property. */
function primitivePropertyFacts(
  n: ts.PropertyAssignment,
  checker: Checker,
  anchor: Anchor,
): CaptureFacts | undefined {
  if (!ts.isObjectLiteralExpression(n.parent) || ts.isComputedPropertyName(n.name)) {
    return;
  }
  let literal = n.initializer;
  while (ts.isParenthesizedExpression(literal)) {
    literal = literal.expression;
  }
  if (
    !(
      ts.isStringLiteral(literal) ||
      ts.isNoSubstitutionTemplateLiteral(literal) ||
      ts.isNumericLiteral(literal) ||
      ts.isBigIntLiteral(literal) ||
      literal.kind === ts.SyntaxKind.TrueKeyword ||
      literal.kind === ts.SyntaxKind.FalseKeyword ||
      literal.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isPrefixUnaryExpression(literal) &&
        ((literal.operator === ts.SyntaxKind.PlusToken && ts.isNumericLiteral(literal.operand)) ||
          (literal.operator === ts.SyntaxKind.MinusToken &&
            (ts.isNumericLiteral(literal.operand) || ts.isBigIntLiteral(literal.operand)))))
    )
  ) {
    return;
  }
  const own = checker.getSymbolAtLocation(n.name);
  const selected = own && checker.getPropertyOfType(checker.getTypeAtLocation(n.parent), own.name);
  const exact = (s: NativeSymbol | undefined) =>
    s?.declarations.length === 1 && s.declarations[0].resolve() === n;
  const actual = checker.getTypeAtLocation(n);
  // Own binder and selected property may be distinct native symbols. Each
  // must describe this exact declaration; an overwritten spread is not it.
  if (
    !selected ||
    !exact(own) ||
    !exact(selected) ||
    checker.getTypeOfSymbolAtLocation(selected, n).id !== actual.id
  ) {
    return;
  }
  const value = checker.getTypeAtLocation(literal);
  const allowed = (t: Type) =>
    !t.isErrorType() &&
    !t.getAliasSymbol() &&
    !t.getSymbol() &&
    (t.id === checker.getBooleanType().id ||
      [
        TypeFlags.Number,
        TypeFlags.String,
        TypeFlags.BigInt,
        TypeFlags.NumberLiteral,
        TypeFlags.StringLiteral,
        TypeFlags.BigIntLiteral,
        TypeFlags.BooleanLiteral,
        TypeFlags.Null,
      ].includes(t.flags));
  const base = checker.getBaseTypeOfLiteralType(value);
  if (
    !allowed(value) ||
    !allowed(actual) ||
    !allowed(base) ||
    (actual.id !== value.id && actual.id !== base.id)
  ) {
    return;
  }
  const atoms = typeFacts(actual, checker, anchor);
  const widened = actual.id !== base.id ? typeFacts(base, checker, anchor) : undefined;
  return {
    label: "primitive property's inferred native type",
    atoms,
    ...(widened?.every((a): a is string => typeof a === "string") ? { scalarBase: widened } : {}),
  };
}

/** A returned object-literal method can be contextually typed just like a
 * function-valued property. Class members and explicitly annotated returns
 * do not earn a new observation or a direct expression boundary. */
export function capturedReturnSite(
  n: ts.Node,
): n is ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration {
  return (
    (ts.isArrowFunction(n) ||
      ts.isFunctionExpression(n) ||
      (ts.isMethodDeclaration(n) && ts.isObjectLiteralExpression(n.parent))) &&
    !n.type
  );
}

function structuralObject(t: Type) {
  return (
    t.isObjectType() &&
    !t.isTypeReference() &&
    !!(t.objectFlags & (ObjectFlags.Anonymous | ObjectFlags.Mapped | ObjectFlags.ReverseMapped))
  );
}

/** A native query can select two instantiated anonymous records or callable
 * values with the same declaration and display. Follow only actual selected
 * data/signature types of those surfaces, not members of arbitrary nominal
 * classes, namespaces or declarationless globals. */
function queryFacts(
  type: Type,
  checker: Checker,
  site: ts.TypeQueryNode,
  anchor: Anchor,
  prior?: readonly Atom[],
): CaptureFacts {
  const local: Atom[] = [];
  const seenLocal = new Set<number>();
  const same = (a: Atom, b: Atom) =>
    typeof a === "string" || typeof b === "string"
      ? a === b
      : a.relative === b.relative && a.kind === b.kind;
  function localOwner(d: ts.Node): boolean {
    const owner = anchor(d);
    if (prior) {
      const index = prior.findIndex((a) => same(a, owner));
      if (index < 0) {
        return false;
      }
      seenLocal.add(index);
      return true;
    }
    if (typeof owner === "string") {
      return false;
    }
    if (!local.some((a) => same(a, owner))) {
      local.push(owner);
    }
    return true;
  }
  let remaining = 256;
  function unavailable(): never {
    throw new UnprovedCaptureType("Cannot certify selected native type query owners");
  }
  function charge() {
    if (--remaining < 0) {
      unavailable();
    }
  }
  const facts = latentFacts("native type query", () => {
    if (type.isErrorType()) {
      return;
    }
    const atoms = typeFacts(type, checker, anchor, (part, selected, read) => {
      if (selected) {
        charge();
        if (part.isErrorType()) {
          unavailable();
        }
      }
      if (!structuralObject(part) || !part.isObjectType() || part.getAliasSymbol()) {
        return [];
      }
      const declarations = part.getSymbol()?.declarations;
      const owner = declarations?.length === 1 && declarations[0].resolve();
      const record =
        !!owner && (ts.isObjectLiteralExpression(owner) || ts.isTypeLiteralNode(owner));
      const functionOwner = !!owner && ts.isFunctionLike(owner);
      // Discover actual relative callable owners only on initial capture. A
      // receiver must encounter every previously authenticated owner, including
      // a local constituent of a union, not infer a fresh scope from its bytes.
      const localCallable = functionOwner && localOwner(owner);
      const callable =
        functionOwner &&
        (localCallable || selected || !!(part.objectFlags & ObjectFlags.Instantiated));
      if (!record && !callable) {
        return [];
      }
      if (!owner) {
        unavailable();
      }
      charge();
      const atoms: Atom[] = [];
      function checkedRead(value: Type): Atom[] {
        charge();
        if (value.isErrorType()) {
          unavailable();
        }
        return read(value);
      }
      function add(label: string, value: Type) {
        atoms.push(label, ...checkedRead(value));
      }
      if (record) {
        // A selected member may actually have come from an underlying spread
        // declaration. The native selected symbol, not source property spelling,
        // gives its authority.
        for (const member of checker.getPropertiesOfType(part)) {
          const value = checker.getTypeOfPropertyOfType(part, member.name);
          if (
            !value ||
            !member.declarations.length ||
            checker.getPropertyOfType(part, member.name)?.id !== member.id ||
            checker.getTypeOfSymbolAtLocation(member, site).id !== value.id
          ) {
            unavailable();
          }
          atoms.push("member", member.name, ...symbolFacts(member, anchor));
          add("selected type", value);
        }
        if (checker.getIndexInfosOfType(part).length) {
          unavailable();
        }
      }
      const calls = checker.getSignaturesOfType(part, SignatureKind.Call);
      if (checker.getSignaturesOfType(part, SignatureKind.Construct).length || calls.length > 1) {
        unavailable();
      }
      if (calls.length) {
        const sig = calls[0];
        const declaration = sig.declaration?.resolve();
        if (
          !declaration ||
          !ts.isFunctionLike(declaration) ||
          checker.isUnknownSignature(sig) ||
          (record ? declaration.parent !== owner : declaration !== owner)
        ) {
          unavailable();
        }
        atoms.push("selected callable", anchor(declaration));
        for (const [i, param] of sig.getParameters().entries()) {
          const d = param.declarations.length === 1 && param.declarations[0].resolve();
          if (!d || !ts.isParameterDeclaration(d) || d.parent !== declaration) {
            unavailable();
          }
          atoms.push("parameter", String(i), anchor(d));
          add("selected input", checker.getParameterType(sig, i));
        }
        const receiver = sig.getThisParameter();
        if (receiver) {
          const d = receiver.declarations.length === 1 && receiver.declarations[0].resolve();
          if (!d || !ts.isParameterDeclaration(d) || d.parent !== declaration) {
            unavailable();
          }
          atoms.push("receiver", anchor(d));
          add("selected this", checker.getTypeOfSymbolAtLocation(receiver, site));
        }
        for (const parameter of sig.getTypeParameters()) {
          const declarations = parameter.getSymbol()?.declarations;
          const d = declarations?.length === 1 && declarations[0].resolve();
          if (!d || !ts.isTypeParameterDeclaration(d) || d.parent !== declaration) {
            unavailable();
          }
          add("type parameter", parameter);
          const constraint = parameter.getConstraint();
          const fallback = parameter.getDefault();
          if (constraint) {
            add("constraint", constraint);
          }
          if (fallback) {
            add("default", fallback);
          }
        }
        for (const argument of sig.getTypeArguments()) {
          add("type argument", argument);
        }
        atoms.push("result", ...signatureResultFacts(sig, checker, anchor, checkedRead));
      } else if (callable) {
        unavailable();
      }
      return atoms;
    });
    if (prior && seenLocal.size !== prior.length) {
      unavailable();
    }
    return atoms;
  });
  const owners = prior ?? local;
  return { ...facts, ...(owners.length ? { queryLocal: owners } : {}) };
}

/** Exact existing native facts suffice for a closed anonymous data surface
 * or an actual named callable with closed native signature leaves. Collect
 * only actual declaration owners; primitive leaves have none.
 * Other structural members need the separately certified directional peer.
 * This is a bounded completeness test, not a description of arbitrary types. */
function closedMemberBindings(type: Type, checker: Checker, anchor: Anchor): Atom[] | undefined {
  const bindings: Atom[] = [];
  const active = new Set<Type>();
  let remaining = 256;
  function closed(t: Type, path: readonly string[], dataSurface = true): boolean {
    if (--remaining < 0 || t.isErrorType() || t.getAliasSymbol()) {
      return false;
    }
    if (t.isTypeParameter()) {
      const declarations = t.getSymbol()?.declarations;
      const d = declarations?.length === 1 && declarations[0].resolve();
      if (!d || !ts.isTypeParameterDeclaration(d) || checker.getTypeAtLocation(d).id !== t.id) {
        return false;
      }
      bindings.push(JSON.stringify(path), anchor(d));
      return true;
    }
    if (t.isUnionType() || t.isIntersectionType()) {
      return t.getTypes().every((part, i) => closed(part, [...path, `slot:${i}`], dataSurface));
    }
    if (
      !t.getSymbol() &&
      !(t.flags & (TypeFlags.EnumLike | TypeFlags.UniqueESSymbol)) &&
      (!!(t.flags & TypeFlags.Intrinsic) || t.isLiteralType())
    ) {
      return true;
    }
    if (
      !dataSurface ||
      !structuralObject(t) ||
      !t.isObjectType() ||
      !(t.objectFlags & ObjectFlags.Anonymous) ||
      active.has(t) ||
      checker.getIndexInfosOfType(t).length ||
      checker.getSignaturesOfType(t, SignatureKind.Construct).length
    ) {
      return false;
    }
    const owners = t.getSymbol()?.declarations;
    const properties = checker.getPropertiesOfType(t);
    if (checker.getSignaturesOfType(t, SignatureKind.Call).length) {
      // Stock printing may detach an ordinary local named function. Only its
      // exact, simple native signature can certify unchanged owner evidence.
      const sig = path.length || properties.length ? undefined : concreteSignature(checker, t);
      const d = sig?.declaration?.resolve();
      if (
        !sig ||
        !d ||
        sig.getThisParameter() ||
        !(
          (ts.isFunctionDeclaration(d) && d.name) ||
          ((ts.isArrowFunction(d) || ts.isFunctionExpression(d)) &&
            ts.isVariableDeclaration(d.parent) &&
            ts.isIdentifier(d.parent.name) &&
            d.parent.initializer === d)
        ) ||
        owners?.length !== 1 ||
        owners[0].resolve() !== d ||
        checker.getTypeAtLocation(d).id !== t.id
      ) {
        return false;
      }
      bindings.push("named callable", anchor(d));
      return (
        sig.getParameters().every((p, i) => {
          const parameter = p.declarations.length === 1 && p.declarations[0].resolve();
          return (
            !!parameter &&
            ts.isParameterDeclaration(parameter) &&
            parameter.parent === d &&
            closed(checker.getParameterType(sig, i), [`parameter:${i}`], false)
          );
        }) && closed(checker.getReturnTypeOfSignature(sig), ["return"], false)
      );
    }
    active.add(t);
    try {
      return properties.every((member) => {
        const d = member.declarations.length === 1 && member.declarations[0].resolve();
        if (
          !d ||
          !(
            ts.isPropertyAssignment(d) ||
            ts.isShorthandPropertyAssignment(d) ||
            ts.isPropertySignatureDeclaration(d)
          ) ||
          ts.isComputedPropertyName(d.name) ||
          !owners?.some((owner) => owner.resolve() === d.parent)
        ) {
          return false;
        }
        const value = checker.getTypeOfPropertyOfType(t, member.name);
        return !!value && closed(value, [...path, `member:${member.name}`]);
      });
    } finally {
      active.delete(t);
    }
  }
  return closed(type, []) ? bindings : undefined;
}

export function arrayFacts(n: ts.ArrayLiteralExpression, c: Checker, anchor: (d: ts.Node) => Atom) {
  let opaque = false;
  const facts = latentFacts("array construction", () => {
    const t = c.getTypeAtLocation(n);
    return t.isErrorType()
      ? undefined
      : typeFacts(t, c, anchor, (part) => {
          if (structuralObject(part)) {
            const bindings = closedMemberBindings(part, c, anchor);
            if (bindings) {
              return bindings;
            }
            opaque = true;
          }
          return [];
        });
  });
  return { ...facts, ...(opaque ? { opaque: true as const } : {}) };
}

/** The native AST represents assignment patterns as literal expressions.
 * Follow only target positions. Computed keys and default values construct
 * ordinary values even inside a destructuring assignment. */
export function assignmentPattern(node: ts.ArrayLiteralExpression): boolean {
  for (let n: ts.Node = node; n.parent; n = n.parent) {
    const p = n.parent;
    if (ts.isBinaryExpression(p)) {
      return p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    }
    if (ts.isForOfStatement(p)) {
      return p.initializer === n;
    }
    if (
      !(
        ts.isParenthesizedExpression(p) ||
        ts.isArrayLiteralExpression(p) ||
        ts.isSpreadElement(p) ||
        ts.isSpreadAssignment(p) ||
        ts.isObjectLiteralExpression(p) ||
        (ts.isPropertyAssignment(p) && p.initializer === n)
      )
    ) {
      return false;
    }
  }
  return false;
}

/** Compute the same observation in both revisions. There is no reliance on
 * native symbol/type IDs remaining stable between checker lifetimes. */
export function inspectCapture(
  n: ts.Node,
  checker: Checker,
  anchor: Anchor,
  typeQuery = false,
  queryLocal?: readonly Atom[],
): CaptureFacts | undefined {
  const owner = (node: ts.Node | undefined): CaptureFacts => ({
    label: `owner of '${n.getText()}'`,
    atoms: [node ? anchor(node) : "module:" + n.getSourceFile().fileName],
  });
  const valueReceiver = (): CaptureFacts => {
    const frame = receiverOwner(n);
    const identity = owner(frame);
    // A function expression may acquire a different contextual this type
    // without changing lexical owner. The two sides of a class also differ.
    let type = checker.getTypeAtLocation(n);
    if (frame && ts.isObjectLiteralExpression(frame.parent) && type.isObjectType()) {
      // A native result check can describe a method's own object via an
      // equivalent type literal. Use the real object's occurrence only when
      // TS agrees in both directions; do not erase a changed explicit receiver.
      const self = checker.getTypeAtLocation(frame.parent);
      if (
        self.isObjectType() &&
        checker.isTypeAssignableTo(type, self) &&
        checker.isTypeAssignableTo(self, type) &&
        checker.typeToString(type, undefined, TypeFormatFlags.NoTruncation) ===
          checker.typeToString(self, undefined, TypeFormatFlags.NoTruncation)
      ) {
        type = self;
      }
    }
    identity.atoms.push(...typeFacts(type, checker, anchor));
    return identity;
  };
  // Native array and tuple syntax has an implicit declaration owner even
  // though there is no authored identifier to capture. Preserve that owner
  // across private peer snapshots as well as actual copied type syntax.
  if (!typeQuery && ts.isArrayLiteralExpression(n) && !assignmentPattern(n)) {
    const type = checker.getTypeAtLocation(n);
    // An unbounded array cannot acquire a fixed tuple shape simply because
    // its bytes moved. This is one-way: already-fixed tuples may widen, and
    // legal covariance does not require the element types to be identical.
    if (!checker.isArrayType(type) || checker.isTupleType(type)) {
      return;
    }
    return latentFacts("unbounded array literal's native owner or shape", () => {
      const owner = type.isTypeReference() ? type.getTarget().getSymbol() : undefined;
      return owner?.declarations.length ? symbolFacts(owner, anchor) : undefined;
    });
  }
  if (ts.isArrayTypeNode(n) || ts.isTupleTypeNode(n)) {
    const type = checker.getTypeFromTypeNode(n);
    if (type.isTypeReference()) {
      const symbol = type.getTarget().getSymbol();
      const atoms = symbol
        ? symbolFacts(symbol, anchor)
        : checker.getPropertiesOfType(type).flatMap((member) => symbolFacts(member, anchor));
      return { label: "implicit native array/tuple owner", atoms };
    }
    return { label: "implicit native array/tuple owner", atoms: ["unresolved"] };
  }
  if (ts.isTypeQueryNode(n)) {
    // The value binding may remain the very same declaration even when the
    // checker selects a different flow-sensitive type for an authored query.
    // Preserve that native selection as well as its ordinary child bindings.
    return queryFacts(checker.getTypeFromTypeNode(n), checker, n, anchor, queryLocal);
  }
  if (ts.isImportTypeNode(n)) {
    return {
      label: "native import type",
      atoms: typeFacts(checker.getTypeFromTypeNode(n), checker, anchor),
    };
  }
  if (n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword) {
    return valueReceiver();
  }
  if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.NewKeyword) {
    return owner(receiverOwner(n));
  }
  if (ts.isThisTypeNode(n)) {
    // In a method's type annotation, polymorphic this belongs to the native
    // class/interface, not to an arrow or an ordinary method's value receiver.
    return owner(
      checker.getSymbolAtLocation(n)?.declarations[0]?.resolve() ?? receiverOwner(n, "type"),
    );
  }
  if (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword) {
    return owner(undefined);
  }
  if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) {
    return owner(suspensionOwner(n));
  }
  if (ts.isPrivateIdentifier(n)) {
    const symbol = checker.getSymbolAtLocation(n) ?? lexicalPrivateMember(checker, n.text, n);
    return { label: `private brand '${n.text}'`, atoms: symbolFacts(symbol, anchor) };
  }
  if (ts.isIdentifier(n) && (typeQuery || !isLiteralName(n))) {
    // In a native type query, the value receiver is an Identifier rather
    // than a ThisKeyword. A declared this pseudo-parameter is not a read.
    if (n.text === "this" && !(ts.isParameterDeclaration(n.parent) && n.parent.name === n)) {
      return valueReceiver();
    }
    const symbol =
      ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
        ? checker.getShorthandAssignmentValueSymbol(n.parent)
        : checker.getSymbolAtLocation(n);
    if (n.text === "arguments" && !symbol?.declarations.length) {
      return owner(receiverOwner(n));
    }
    return { label: `binding '${n.text}'`, atoms: symbolFacts(symbol, anchor) };
  }
  if (!typeQuery && ts.isPropertyAssignment(n)) {
    return primitivePropertyFacts(n, checker, anchor);
  }
  // Finding the same function declaration is insufficient: an unannotated
  // return (including a predicate) may have gained a different contextual type.
  // An explicitly typed return already has ordinary source binding evidence.
  if (!typeQuery && capturedReturnSite(n)) {
    return latentFacts("nested function's inferred return or narrowing", () => {
      const signature = checker.getSignatureFromDeclaration(n);
      return signature.declaration?.resolve() === n &&
        !checker.isUnknownSignature(signature) &&
        !checker.getReturnTypeOfSignature(signature).isErrorType()
        ? signatureResultFacts(signature, checker, anchor)
        : undefined;
    });
  }
  if (
    ts.isParameterDeclaration(n) &&
    !n.type &&
    ts.isFunctionLike(n.parent) &&
    "body" in n.parent
  ) {
    return {
      label: `contextual type of parameter '${n.name.getText()}'`,
      atoms: typeFacts(checker.getTypeAtLocation(n.name), checker, anchor),
    };
  }
  if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) {
    const signature = checker.getResolvedSignature(n);
    const declaration = signature.declaration?.resolve();
    const atoms: Atom[] = [declaration ? anchor(declaration) : "synthetic"];
    for (const type of checker.getTypeArgumentsForResolvedSignature(signature)) {
      atoms.push("argument", ...typeFacts(type, checker, anchor));
    }
    const callee = ts.isTaggedTemplateExpression(n) ? n.tag : n.expression;
    const target = checker.getTypeAtLocation(callee);
    if (target.isUnionType() || target.isIntersectionType()) {
      // A union's resolved signature may expose only the first constituent's
      // declaration. Keep its actual candidate group, inputs and result too.
      atoms.push(
        "group",
        ...typeFacts(target, checker, anchor),
        "result",
        ...typeFacts(checker.getReturnTypeOfSignature(signature), checker, anchor),
      );
      if (!ts.isTaggedTemplateExpression(n)) {
        for (const arg of n.arguments ?? []) {
          atoms.push("input", ...typeFacts(checker.getTypeAtLocation(arg), checker, anchor));
        }
      }
    }
    return { label: "native overload or instantiation", atoms };
  }
}
