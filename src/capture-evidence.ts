/** Re-check only facts that relocation can change. TypeScript supplies actual
 * declarations, overloads and inferred types; a spelling is never a binding. */
import * as ts from "typescript/ast";
import {
  type Checker,
  type Symbol as NativeSymbol,
  type Type,
  TypeFormatFlags,
} from "typescript/sync";
import { lexicalPrivateMember, receiverOwner } from "./lexical-owner.ts";

export type Atom = string | { readonly relative: number; readonly kind: ts.SyntaxKind };
type Anchor = (declaration: ts.Node) => Atom;
type Facts = { label: string; atoms: Atom[] };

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
      throw new Error(
        "Could not resolve a captured declaration in the current TypeScript snapshot",
      );
    }
    return [anchor(declaration)];
  });
}

/** Native type displays distinguish instantiations; supplement them with real
 * declaration identities, including the arguments hidden behind a named alias.
 * This is a context-change check, never a means of constructing type syntax. */
export function typeFacts(
  type: Type,
  checker: Checker,
  anchor: Anchor,
  seen = new Set<number>(),
): Atom[] {
  if (seen.has(type.id)) {
    return ["recursive"];
  }
  const atoms: Atom[] = [
    String(type.flags),
    checker.typeToString(type, undefined, TypeFormatFlags.NoTruncation),
  ];
  const alias = type.getAliasSymbol();
  const symbol = type.getSymbol();
  if (alias) {
    atoms.push("alias", ...symbolFacts(alias, anchor));
  }
  if (symbol) {
    atoms.push("symbol", ...symbolFacts(symbol, anchor));
  }
  seen.add(type.id);
  const children = [...type.getAliasTypeArguments()];
  if (type.isTypeReference()) {
    children.push(...checker.getTypeArguments(type));
  }
  if (type.isUnionType() || type.isIntersectionType()) {
    children.push(...type.getTypes());
  }
  for (const child of children) {
    atoms.push("(", ...typeFacts(child, checker, anchor, seen), ")");
  }
  seen.delete(type.id);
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

/** Compute the same observation in both revisions. There is no reliance on
 * native symbol/type IDs remaining stable between checker lifetimes. */
export function inspectCapture(
  n: ts.Node,
  checker: Checker,
  anchor: Anchor,
  typeQuery = false,
): Facts | undefined {
  const owner = (node: ts.Node | undefined): Facts => ({
    label: `owner of '${n.getText()}'`,
    atoms: [node ? anchor(node) : "module:" + n.getSourceFile().fileName],
  });
  const valueReceiver = (): Facts => {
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
