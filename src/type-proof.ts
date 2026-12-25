import * as ast from "typescript/ast";
import { type Checker, SignatureKind, type Snapshot, type Type } from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import type { CapturedExpression } from "./capture-types.ts";
import { concreteSignature, sameInputs } from "./captured-callable.ts";
import { callAt } from "./compiler-proof.ts";
import { retainsTypeIdentity } from "./compiler-result.ts";
import { firstProject, type ProjectSelector } from "./native-project.ts";
import { literalKeys } from "./reflection-keys.ts";
import { needsStatementSeparator } from "./statement-list.ts";
import {
  applicationAnchor,
  type DeclarationAnchor,
  declarationKey,
  scalarSpelling,
  type TypeOccurrence,
  type TypeOrigin,
  type TypeRecipe,
} from "./type-recipe.ts";

// The frozen origin is a capability, not a user-supplied argument index.
// It keeps its capture-time proof only while the original recipe survives;
// another argument or even an identical source spelling cannot manufacture it.
const inlineReceipts = new WeakMap<Extract<TypeOrigin, { argument: number }>, CapturedExpression>();

function typeAt(source: ast.SourceFile, start: number, end: number): ast.TypeNode | undefined {
  let n: ast.Node | undefined = ast.getTokenAtPosition(source, start);
  while (n) {
    if (n.getStart() === start && n.end === end && ast.isTypeNode(n)) {
      return n;
    }
    n = n.parent;
  }
}
/** The authored callback's genuine native contextual and actual callable
 * are checked against the resolved formal. Retain the caller's own return
 * even when TS accepts it under a void context. Only inline function
 * literals qualify; moving a property reference can change its receiver even
 * when the callable's type is unchanged. */
export function inlineCallableType(
  checker: Checker,
  call: ast.CallExpression,
  index: number,
): Type | undefined {
  const arg = call.arguments[index];
  if (!arg) {
    return;
  }
  let expression = arg;
  while (ast.isParenthesizedExpression(expression)) {
    expression = expression.expression;
  }
  if (!ast.isArrowFunction(expression) && !ast.isFunctionExpression(expression)) {
    return;
  }
  const signature = checker.getResolvedSignature(call);
  if (checker.isUnknownSignature(signature)) {
    return;
  }
  const actual = checker.getTypeAtLocation(arg);
  const contextual = checker.getContextualType(arg) ?? checker.getContextualType(expression);
  const formal = checker.getParameterType(signature, index);
  if (
    !contextual ||
    !checker.getSignaturesOfType(actual, SignatureKind.Call).length ||
    !retainsTypeIdentity(checker, contextual, formal, call) ||
    !checker.isTypeAssignableTo(actual, formal)
  ) {
    return;
  }
  if (!retainsTypeIdentity(checker, actual, formal, call)) {
    const source = concreteSignature(checker, actual);
    const target = concreteSignature(checker, formal);
    if (!source || !target || !sameInputs(checker, source, target, call)) {
      return;
    }
  }
  return actual;
}

function authentic(
  c: Checker,
  call: ast.CallExpression,
  origin: TypeOrigin,
  anchor: DeclarationAnchor,
): Type | undefined {
  if (!("slot" in origin)) {
    return;
  }
  const sig = c.getResolvedSignature(call);
  if (c.isUnknownSignature(sig)) {
    return;
  }
  let type: Type | undefined = c.getTypeArgumentsForResolvedSignature(sig)[origin.slot];
  for (const step of origin.path) {
    if (!type) {
      return;
    }
    if (typeof step === "string") {
      const field = c.getPropertyOfType(type, step);
      type = field && c.getTypeOfSymbol(field);
    } else if (typeof step === "number") {
      type =
        type.isTypeReference() && (c.isTupleType(type) || c.isArrayType(type))
          ? c.getTypeArguments(type)[step]
          : undefined;
    } else if ("field" in step) {
      const matches = c
        .getPropertiesOfType(type)
        .filter((s) => declarationKey(s, anchor) === step.field);
      type = matches.length === 1 ? c.getTypeOfSymbol(matches[0]) : undefined;
    } else {
      const members = type.isUnionType() || type.isIntersectionType() ? type.getTypes() : [];
      const matches = members.filter(
        (t) => declarationKey(t.getAliasSymbol() ?? t.getSymbol(), anchor) === step.member,
      );
      type = matches.length === 1 ? matches[0] : undefined;
    }
  }
  return type;
}
function verified(
  c: Checker,
  call: ast.CallExpression,
  candidate: ast.TypeNode,
  origin: TypeOrigin,
  authored: boolean,
  anchor: DeclarationAnchor,
): boolean {
  const rebound = c.getTypeFromTypeNode(candidate);
  if (rebound.isErrorType()) {
    return false;
  }
  if ("scalar" in origin) {
    return scalarSpelling(c, rebound) === origin.scalar;
  }
  const expected = authentic(c, call, origin, applicationAnchor(call, anchor));
  if (!expected || expected.isErrorType()) {
    return false;
  }
  if (retainsTypeIdentity(c, expected, rebound, call)) {
    return true;
  }
  // A pasted generic function literal can legitimately obtain fresh native
  // IDs for its local binders. The capture ledger additionally verifies every
  // binding in the copied source, including which receiver owns a type query.
  if (!("slot" in origin)) {
    return false;
  }
  const explicit = call.typeArguments?.[origin.slot];
  return (
    authored &&
    !origin.path.length &&
    !!explicit &&
    candidate.getText() === explicit.getText() &&
    c.getTypeFromTypeNode(explicit).id === expected.id
  );
}

export function verifyTypeOccurrences(
  c: Checker,
  source: ast.SourceFile,
  range: { start: number; end: number } | undefined,
  uses: readonly TypeOccurrence[],
  caller: () => string,
  anchor: DeclarationAnchor,
  ledger: CaptureLedger,
): void {
  const original = range && callAt(source, range);
  for (const use of uses) {
    const node = typeAt(source, use.start, use.end);
    const capture = "argument" in use.origin && inlineReceipts.get(use.origin);
    const valid =
      node &&
      ("argument" in use.origin
        ? capture && ledger.verifyPeer({ ...use, capture }, source, c, anchor)
        : original && verified(c, original, node, use.origin, use.authored, anchor));
    if (!valid) {
      throw new Error(
        `${caller()}: ${use.at}: cannot reify this type splice here; use an accessible caller type`,
      );
    }
  }
}

/** Bind the proposed source type in a throwaway native sibling while the
 * actual application still exists in its original lexical/contextual scope.
 * No emitted spans, root files, or builder calls are added by this probe. */
function withApplicationPeer<T>(
  call: ast.CallExpression,
  text: string,
  open: (source: string) => Snapshot,
  anchor: DeclarationAnchor,
  select: ProjectSelector,
  read: (
    checker: Checker,
    original: ast.CallExpression,
    candidate: ast.TypeNode,
    bind: DeclarationAnchor,
  ) => T,
): T | undefined {
  const file = call.getSourceFile();
  const start = call.getStart();
  const prefix = `${needsStatementSeparator(call) ? ";" : ""}((function():boolean{return true;})() ? `;
  const left = prefix + call.getText() + " : (void (0 as unknown as ";
  const suffix = "), (function():never{throw 0;})()))";
  const overlay = file.text.slice(0, start) + left + text + suffix + file.text.slice(call.end);
  using snap = open(overlay);
  const { program, checker } = select(snap);
  const source = program.getSourceFile(file.fileName);
  if (source?.text !== overlay) {
    return;
  }
  const original = callAt(source, { start: start + prefix.length, end: call.end + prefix.length });
  const type = typeAt(source, start + left.length, start + left.length + text.length);
  // This read-only probe did not edit the project's provenance ledger. Only
  // declarations from original bytes have an identity in it.
  const bind: DeclarationAnchor = (node) => {
    const p = node.getStart();
    if (node.getSourceFile().fileName !== file.fileName || p < start) {
      return anchor(node);
    }
    const end = start + left.length + text.length + suffix.length;
    if (p >= end) {
      return anchor(node, p - (end - call.end));
    }
    if (p >= start + prefix.length && p < call.end + prefix.length) {
      return anchor(node, p - prefix.length);
    }
  };
  return original && type ? read(checker, original, type, bind) : undefined;
}

/** A builder can retain a quote from one application and replay it in
 * another file or another macro. Verify the portable type against its
 * actual original callback now. The receipt is only binding evidence:
 * each use must additionally prove the raw and outward native type. */
export function captureInlineType(
  call: ast.CallExpression,
  index: number,
  text: string,
  open: (source: string) => Snapshot,
  anchor: DeclarationAnchor,
  ledger: CaptureLedger,
  select: ProjectSelector,
): TypeRecipe | undefined {
  return withApplicationPeer(
    call,
    text,
    open,
    anchor,
    select,
    (checker, original, candidate, bind) => {
      const actual = inlineCallableType(checker, original, index);
      const rebound = checker.getTypeFromTypeNode(candidate);
      if (
        !actual ||
        rebound.isErrorType() ||
        !retainsTypeIdentity(checker, actual, rebound, original)
      ) {
        return;
      }
      const receipt = ledger.capturePeer(candidate, checker, bind);
      if (receipt) {
        const origin = Object.freeze({ argument: index });
        inlineReceipts.set(origin, receipt);
        return { text, origin };
      }
    },
  );
}

/** TS 7 has no public checker.keyof(Type). Bind a real keyof type node at
 * this exact application, only for a requested remap; no type evaluator or
 * added public type parameter. Original and proposed operand share a checker. */
export function nativeOutputKeys(
  call: ast.CallExpression,
  recipe: TypeRecipe,
  open: (source: string) => Snapshot,
  anchor: DeclarationAnchor,
  select: ProjectSelector = firstProject,
): ReadonlySet<string> | undefined {
  return withApplicationPeer(
    call,
    `keyof (${recipe.text})`,
    open,
    anchor,
    select,
    (checker, original, type, bind) => {
      if (
        !ast.isTypeOperatorNode(type) ||
        !ast.isParenthesizedTypeNode(type.type) ||
        !verified(checker, original, type.type.type, recipe.origin, !!recipe.copy, bind)
      ) {
        return;
      }
      return literalKeys(checker.getTypeFromTypeNode(type));
    },
  );
}
