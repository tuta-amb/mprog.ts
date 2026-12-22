import * as ast from "typescript/ast";
import type { Checker } from "typescript/sync";

const K = ast.SyntaxKind;
type Constant =
  | string
  | number
  | boolean
  | bigint
  | null
  | readonly Constant[]
  | { readonly [key: string]: Constant };
/** Interpret data, never user calls. In particular, a literal *type* is not a pure expression. */
export function constantValue(checker: Checker, input: ast.Expression): Constant {
  const active = new Set<number>();
  function fail(node: ast.Node, msg = "expected a compile-time constant"): never {
    throw new Error(`${msg}: ${node.getText().slice(0, 160)}`);
  }
  function read(n: ast.Expression, depth: number): Constant {
    if (depth > 128) {
      return fail(n, "constant expression is too deep");
    }
    const inner = (x: ast.Expression) => read(x, depth + 1);
    if (
      ast.isParenthesizedExpression(n) ||
      ast.isAsExpression(n) ||
      ast.isSatisfiesExpression(n) ||
      ast.isNonNullExpression(n) ||
      ast.isTypeAssertion(n)
    ) {
      return inner(n.expression);
    }
    if (ast.isNumericLiteral(n)) {
      return Number(n.text);
    }
    if (ast.isBigIntLiteral(n)) {
      return BigInt(n.text.replace(/n$/, ""));
    }
    if (ast.isStringLiteral(n) || ast.isNoSubstitutionTemplateLiteral(n)) {
      return n.text;
    }
    if (n.kind === K.TrueKeyword) {
      return true;
    }
    if (n.kind === K.FalseKeyword) {
      return false;
    }
    if (n.kind === K.NullKeyword) {
      return null;
    }
    if (ast.isIdentifier(n)) {
      const sym = checker.getSymbolAtLocation(n);
      const decl = sym?.valueDeclaration?.resolve();
      if (
        !sym ||
        !decl ||
        !ast.isVariableDeclaration(decl) ||
        !decl.initializer ||
        !(decl.parent.flags & ast.NodeFlags.Const) ||
        decl.getSourceFile() !== n.getSourceFile() ||
        decl.end > n.getStart() ||
        active.has(sym.id)
      ) {
        return fail(n);
      }
      active.add(sym.id);
      try {
        const value = inner(decl.initializer);
        // Const bindings don't freeze their contents. Only primitive aliases are stable.
        if (value !== null && typeof value === "object") {
          return fail(n, "mutable object aliases are not compile-time constants");
        }
        return value;
      } finally {
        active.delete(sym.id);
      }
    }
    if (ast.isArrayLiteralExpression(n)) {
      return Object.freeze(n.elements.map((x) => inner(x)));
    }
    if (ast.isObjectLiteralExpression(n)) {
      const entries: [string, Constant][] = [];
      for (const p of n.properties) {
        if (
          !ast.isPropertyAssignment(p) ||
          !(
            ast.isIdentifier(p.name) ||
            ast.isStringLiteral(p.name) ||
            ast.isNoSubstitutionTemplateLiteral(p.name) ||
            ast.isNumericLiteral(p.name)
          )
        ) {
          return fail(p);
        }
        if (p.name.text === "__proto__") {
          return fail(p, "prototype setters are not compile-time constants");
        }
        entries.push([p.name.text, inner(p.initializer)]);
      }
      return Object.freeze(Object.fromEntries(entries));
    }
    if (ast.isConditionalExpression(n)) {
      return inner(n.condition) ? inner(n.whenTrue) : inner(n.whenFalse);
    }
    if (ast.isPrefixUnaryExpression(n)) {
      const v = inner(n.operand);
      if (n.operator === K.ExclamationToken) {
        return !v;
      }
      if (typeof v === "number") {
        if (n.operator === K.MinusToken) {
          return -v;
        }
        if (n.operator === K.PlusToken) {
          return v;
        }
        if (n.operator === K.TildeToken) {
          return ~v;
        }
      }
      if (typeof v === "bigint" && n.operator === K.MinusToken) {
        return -v;
      }
      return fail(n);
    }
    if (ast.isBinaryExpression(n)) {
      const a = inner(n.left);
      const op = n.operatorToken.kind;
      if (op === K.AmpersandAmpersandToken) {
        return a && inner(n.right);
      }
      if (op === K.BarBarToken) {
        return a || inner(n.right);
      }
      if (op === K.QuestionQuestionToken) {
        return a ?? inner(n.right);
      }
      const b = inner(n.right);
      if (op === K.EqualsEqualsEqualsToken) {
        return a === b;
      }
      if (op === K.ExclamationEqualsEqualsToken) {
        return a !== b;
      }
      if (typeof a === "string" && typeof b === "string" && op === K.PlusToken) {
        return a + b;
      }
      if (typeof a !== "number" || typeof b !== "number") {
        return fail(n);
      }
      switch (op) {
        case K.PlusToken:
          return a + b;
        case K.MinusToken:
          return a - b;
        case K.AsteriskToken:
          return a * b;
        case K.SlashToken:
          return a / b;
        case K.PercentToken:
          return a % b;
        case K.AsteriskAsteriskToken:
          return a ** b;
        case K.LessThanToken:
          return a < b;
        case K.GreaterThanToken:
          return a > b;
        case K.LessThanEqualsToken:
          return a <= b;
        case K.GreaterThanEqualsToken:
          return a >= b;
        case K.BarToken:
          return a | b;
        case K.AmpersandToken:
          return a & b;
        case K.CaretToken:
          return a ^ b;
        case K.LessThanLessThanToken:
          return a << b;
        case K.GreaterThanGreaterThanToken:
          return a >> b;
        case K.GreaterThanGreaterThanGreaterThanToken:
          return a >>> b;
      }
    }
    if (ast.isTemplateExpression(n)) {
      let s = n.head.text;
      for (const part of n.templateSpans) {
        const v = inner(part.expression);
        if (v !== null && typeof v === "object") {
          return fail(part);
        }
        s += String(v) + part.literal.text;
      }
      return s;
    }
    return fail(n);
  }
  return read(input, 0);
}
