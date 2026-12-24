import * as ast from "typescript/ast";
import type { Checker, Snapshot, Type } from "typescript/sync";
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

function typeAt(source: ast.SourceFile, start: number, end: number): ast.TypeNode | undefined {
  let n: ast.Node | undefined = ast.getTokenAtPosition(source, start);
  while (n) {
    if (n.getStart() === start && n.end === end && ast.isTypeNode(n)) {
      return n;
    }
    n = n.parent;
  }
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
  range: { start: number; end: number },
  uses: readonly TypeOccurrence[],
  caller: () => string,
  anchor: DeclarationAnchor,
): void {
  const original = callAt(source, range);
  for (const use of uses) {
    const node = typeAt(source, use.start, use.end);
    if (!original || !node || !verified(c, original, node, use.origin, use.authored, anchor)) {
      throw new Error(
        `${caller()}: ${use.at}: cannot reify this type splice here; use an accessible caller type`,
      );
    }
  }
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
  const file = call.getSourceFile();
  const start = call.getStart();
  const prefix = `${needsStatementSeparator(call) ? ";" : ""}((function():boolean{return true;})() ? `;
  const left = prefix + call.getText() + " : (void (0 as unknown as ";
  const key = `keyof (${recipe.text})`;
  const suffix = "), (function():never{throw 0;})()))";
  using snap = open(file.text.slice(0, start) + left + key + suffix + file.text.slice(call.end));
  const { program, checker } = select(snap);
  const source = program.getSourceFile(file.fileName);
  if (!source) {
    return;
  }
  const original = callAt(source, { start: start + prefix.length, end: call.end + prefix.length });
  const type = typeAt(source, start + left.length, start + left.length + key.length);
  // This read-only probe did not edit the project's provenance ledger. Only
  // declarations from original bytes have an identity in it.
  const bind: DeclarationAnchor = (node) => {
    const p = node.getStart();
    if (node.getSourceFile().fileName !== file.fileName || p < start) {
      return anchor(node);
    }
    const end = start + left.length + key.length + suffix.length;
    if (p >= end) {
      return anchor(node, p - (end - call.end));
    }
    if (p >= start + prefix.length && p < call.end + prefix.length) {
      return anchor(node, p - prefix.length);
    }
  };
  if (
    !original ||
    !type ||
    !ast.isTypeOperatorNode(type) ||
    !ast.isParenthesizedTypeNode(type.type) ||
    !verified(checker, original, type.type.type, recipe.origin, !!recipe.copy, bind)
  ) {
    return;
  }
  return literalKeys(checker.getTypeFromTypeNode(type));
}
