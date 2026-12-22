import * as ast from "typescript/ast";
import type { Checker, Diagnostic, Snapshot } from "typescript/sync";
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
): ((declaration: ast.VariableDeclaration) => void) | undefined {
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
  // A data argument can import evidence from a const outside the call. Reuse
  // these native diagnostics when the constant reader actually visits that
  // declarator. Sibling declarations and suspended branches are not evidence.
  return (declaration) => {
    const file = declaration.getSourceFile().fileName;
    const start = declaration.getStart();
    report(errors.filter((d) => d.fileName === file && start <= d.pos && d.pos < declaration.end));
  };
}

/** All helper binders are self-contained. Crucially the public type argument
 * appears at the original application site, not inside an invented function
 * where a type query (notably typeof this) could denote a different receiver. */
export const resultWitnessPrefix = (contract: string): string =>
  `(function<R>() { return function<A extends R>(v:A): R { return v; }; })<(${contract})>()((`;

/** Only the driver-created, range-authenticated proof application may be
 * sealed. Test the actual inferred generic argument, not just two printed types. */
export function checkedResultOperand(
  source: ast.SourceFile,
  start: number,
  end: number,
  publicTypeFlags: number,
  checker: Checker,
): ast.Expression | undefined {
  let node: ast.Node | undefined = ast.getTokenAtPosition(source, start);
  while (node && !(ast.isCallExpression(node) && node.getStart() === start && node.end === end)) {
    node = node.parent;
  }
  if (!node || !ast.isCallExpression(node) || node.arguments.length !== 1) {
    return;
  }
  const bind = node.expression;
  if (!ast.isCallExpression(bind) || bind.typeArguments?.length !== 1) {
    return;
  }
  const rebound = checker.getTypeFromTypeNode(bind.typeArguments[0]);
  const signature = checker.getResolvedSignature(node);
  const [inferred] = checker.getTypeArgumentsForResolvedSignature(signature);
  const operand = checker.getTypeAtLocation(node.arguments[0]);
  const result = checker.getReturnTypeOfSignature(signature);
  if (
    inferred &&
    !checker.isUnknownSignature(signature) &&
    // Native IDs are compared only inside this checker. Carry flags, not a
    // stale native handle, to reject a degraded any/error from the source call.
    rebound.id === result.id &&
    result.flags === publicTypeFlags &&
    !operand.isErrorType() &&
    !inferred.isErrorType() &&
    !result.isErrorType() &&
    checker.isTypeAssignableTo(operand, inferred) &&
    checker.isTypeAssignableTo(inferred, result)
  ) {
    return node.arguments[0];
  }
}
