import * as ast from "typescript/ast";
import type { Checker, Diagnostic, Snapshot } from "typescript/sync";
import { portableTypeRecipe, retainsTypeIdentity } from "./compiler-result.ts";
import { firstProject } from "./native-project.ts";

/** Neutralize only comment trivia in a check-only view. A string, regex or raw
 * template containing the same spelling is still ordinary application data.
 * Replacing a single ASCII character preserves every native UTF-16 range. */
export function unsuppressedText(source: ast.SourceFile): string | undefined {
  let changed = false;
  const checked = source.text.replace(
    /@ts-(?:ignore|expect-error|nocheck)/giu,
    (marker: string, offset: number) => {
      const token = ast.getTokenAtPosition(source, offset);
      if (offset >= token.getStart(source)) {
        let ancestor: ast.Node | undefined = token;
        while (ancestor && !ast.isJSDocNodeKind(ancestor.kind)) {
          ancestor = ancestor.parent;
        }
        if (!ancestor) {
          return marker;
        }
      }
      changed = true;
      return " " + marker.slice(1);
    },
  );
  return changed ? checked : undefined;
}

interface BoundaryFile {
  readonly source: ast.SourceFile;
  readonly contains: (position: number) => boolean;
}

/** An authored directive may silence an ordinary application diagnostic. It
 * must never certify a macro argument or expansion. Let the same native
 * program decide, not a second implementation of TypeScript's directive rules.
 * No check-only source is written back or used for JavaScript output. */
export function verifyBoundaries(
  files: readonly BoundaryFile[],
  open: (overlays: ReadonlyMap<string, string>) => Snapshot,
  report: (errors: readonly Diagnostic[]) => void,
) {
  const overlays = new Map<string, string>();
  const boundaries = new Map<string, BoundaryFile["contains"]>();
  for (const file of files) {
    const checked = unsuppressedText(file.source);
    if (checked !== undefined) {
      overlays.set(file.source.fileName, checked);
      boundaries.set(file.source.fileName, file.contains);
    }
  }
  if (overlays.size === 0) {
    return;
  }
  using proof = open(overlays);
  const errors = firstProject(proof).program.getSemanticDiagnostics([...overlays.keys()]);
  report(errors.filter((d) => d.fileName !== undefined && boundaries.get(d.fileName)?.(d.pos)));
  if (!errors.length) {
    return;
  }
  // Reuse the same diagnostics for syntax dependencies at preflight and
  // individual strict-data declarators only when the constant reader visits them.
  const byFile = new Map<string, Diagnostic[]>();
  for (const diagnostic of errors) {
    if (diagnostic.fileName) {
      const list = byFile.get(diagnostic.fileName) ?? [];
      list.push(diagnostic);
      byFile.set(diagnostic.fileName, list);
    }
  }
  function within(node: ast.Node, position: number) {
    return node.getStart() <= position && position < node.end;
  }
  return (node: ast.Node, shallow = false) => {
    const issues = byFile.get(node.getSourceFile().fileName);
    if (issues) {
      report(
        issues.filter(
          (d) =>
            within(node, d.pos) &&
            (!shallow || !node.forEachChild((child) => within(child, d.pos) || undefined)),
        ),
      );
    }
  };
}

/** All helper binders are self-contained. Crucially the public type argument
 * appears at the original application site, not inside an invented function
 * where a type query (notably typeof this) could denote a different receiver.
 * [R] supplies concrete context even when R is never (R | A would collapse
 * to A). P infers the actual argument list without widening its operand. */
export const resultWitnessPrefix = (contract: string): string =>
  `(function<R>() { return function<P extends [R]>(...v:[R] | P): R { return v[0]; }; })<(${contract})>()((`;

interface Range {
  readonly start: number;
  readonly end: number;
}
export interface ResultBoundary {
  readonly original: Range;
  readonly witness: Range;
  readonly declaration: { readonly path: string; readonly index: number };
}
export function callAt(
  source: ast.SourceFile,
  { start, end }: Range,
): ast.CallExpression | undefined {
  let node: ast.Node | undefined = ast.getTokenAtPosition(source, start);
  while (node) {
    if (ast.isCallExpression(node) && node.getStart() === start && node.end === end) {
      return node;
    }
    node = node.parent;
  }
}

export function returnsNever(checker: Checker, call: ast.CallExpression) {
  const signature = checker.getResolvedSignature(call);
  return (
    !checker.isUnknownSignature(signature) &&
    checker.getReturnTypeOfSignature(signature).id === checker.getNeverType().id
  );
}

/** Only driver-owned ranges authorize proof erasure. Both the authentic
 * return of the original call and the replacement live in this checker. */
export function checkedResultOperand(
  source: ast.SourceFile,
  boundary: ResultBoundary,
  checker: Checker,
): { operand: ast.Expression; widening?: string; inferredObject?: boolean } | undefined {
  const node = callAt(source, boundary.witness);
  const original = callAt(source, boundary.original);
  if (!original || !node || node.arguments.length !== 1 || !ast.isAsExpression(node.parent)) {
    return;
  }
  const originalSignature = checker.getResolvedSignature(original);
  const declaration = originalSignature.declaration;
  if (
    checker.isUnknownSignature(originalSignature) ||
    !declaration ||
    declaration.path !== boundary.declaration.path ||
    declaration.index !== boundary.declaration.index
  ) {
    return;
  }
  const authentic = checker.getReturnTypeOfSignature(originalSignature);
  const bind = node.expression;
  if (
    !ast.isCallExpression(bind) ||
    bind.typeArguments?.length !== 1 ||
    !portableTypeRecipe(bind.typeArguments[0])
  ) {
    return;
  }
  const rebound = checker.getTypeFromTypeNode(bind.typeArguments[0]);
  const seal = checker.getTypeFromTypeNode(node.parent.type);
  const signature = checker.getResolvedSignature(node);
  const [parameters] = checker.getTypeArgumentsForResolvedSignature(signature);
  const slots =
    parameters?.isTypeReference() && checker.isTupleType(parameters)
      ? checker.getTypeArguments(parameters)
      : undefined;
  const inferred = slots?.length === 1 ? slots[0] : undefined;
  const operand = checker.getTypeAtLocation(node.arguments[0]);
  const result = checker.getReturnTypeOfSignature(signature);
  if (
    inferred &&
    !checker.isUnknownSignature(signature) &&
    !operand.isErrorType() &&
    !inferred.isErrorType() &&
    rebound.id === result.id &&
    retainsTypeIdentity(checker, authentic, rebound, original) &&
    retainsTypeIdentity(checker, authentic, seal, original) &&
    checker.isTypeAssignableTo(operand, inferred) &&
    checker.isTypeAssignableTo(inferred, authentic)
  ) {
    const regular = authentic.isLiteralType() && authentic.getRegularType();
    if (regular && regular.id !== authentic.id) {
      // The checked type syntax and widening expression share identical spelling
      // only for a native literal. Never invent an expression for a type name.
      let type = bind.typeArguments[0];
      while (ast.isParenthesizedTypeNode(type)) {
        type = type.type;
      }
      if (!ast.isLiteralTypeNode(type)) {
        return;
      }
      return { operand: node.arguments[0], widening: type.literal.getText() };
    }
    return {
      operand: node.arguments[0],
      inferredObject:
        authentic.isObjectType() &&
        authentic.id === operand.id &&
        authentic.id === inferred.id &&
        authentic.id === rebound.id &&
        authentic.id === seal.id,
    };
  }
}

/** Recheck the actual inserted operand, not the generic proof helper.
 * Keeping the inner assertion preserves the public type and context even if
 * inference changes. Only an exact result can use inferred declaration emit. */
export function inferredObjectSurface(source: ast.SourceFile, span: Range, checker: Checker) {
  const n = ast.getTokenAtPosition(source, span.end - 1).parent;
  if (
    !ast.isSatisfiesExpression(n) ||
    n.type.kind !== ast.SyntaxKind.UnknownKeyword ||
    !ast.isAsExpression(n.expression) ||
    n.expression.end !== span.start ||
    n.end !== span.end
  ) {
    throw new Error("Cannot locate the inserted native declaration witness");
  }
  const result = checker.getTypeFromTypeNode(n.expression.type);
  return (
    result.isObjectType() &&
    !result.isErrorType() &&
    checker.getTypeAtLocation(n.expression.expression).id === result.id &&
    checker.getTypeAtLocation(n).id === result.id
  );
}
