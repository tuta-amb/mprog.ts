import * as ast from "typescript/ast";

/** These native wrappers leave the operand's runtime expression intact. */
export function transparentOperand(node: ast.Node): ast.Expression | undefined {
  if (
    ast.isParenthesizedExpression(node) ||
    ast.isAsExpression(node) ||
    ast.isSatisfiesExpression(node) ||
    ast.isNonNullExpression(node) ||
    ast.isTypeAssertion(node) ||
    ast.isExpressionWithTypeArguments(node)
  ) {
    return node.expression;
  }
}

/** Only directly spelled module requests are known here. A dynamic selector
 * is not a promise to resolve or run arbitrary application code at build time. */
export function literalSpecifier(expression: ast.Expression): string | undefined {
  let value = expression;
  while (true) {
    const inner = transparentOperand(value);
    if (!inner) {
      return ast.isStringLiteralLikeNode(value) ? value.text : undefined;
    }
    value = inner;
  }
}

/** A direct macro call produces a value, not an ECMAScript Reference.
 * Most consumer contexts already perform GetValue; these distinguish the two. */
export function needsValueBoundary(call: ast.CallExpression): boolean {
  let n: ast.Node = call;
  while (n.parent) {
    const p = n.parent;
    if (transparentOperand(p) === n) {
      n = p;
      continue;
    }
    return (
      (ast.isTypeOfExpression(p) && p.expression === n) ||
      (ast.isCallExpression(p) && p.expression === n) ||
      (ast.isTaggedTemplateExpression(p) && p.tag === n)
    );
  }
  return false;
}
