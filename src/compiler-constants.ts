import * as ast from "typescript/ast";
import type { Checker, Symbol as NativeSymbol } from "typescript/sync";
import { transparentOperand } from "./compiler-expression.ts";

const K = ast.SyntaxKind;
type Atom = string | number | boolean | bigint | null | undefined;
type Constant = Atom | readonly Constant[] | { readonly [key: string]: Constant };
const atom = (v: Constant): v is Atom => v === null || typeof v !== "object";
const numeric = (v: Constant): v is number | bigint =>
  typeof v === "number" || typeof v === "bigint";

export class ConstantAdmissionError extends Error {
  readonly node: ast.Node;
  readonly reason: string;
  readonly hint: string;
  constructor(
    node: ast.Node,
    reason: string,
    options: { cause?: ConstantAdmissionError; hint?: string } = {},
  ) {
    const { cause, hint = cause?.hint ?? "Use a Quote<T> parameter for runtime syntax." } = options;
    super(`${reason}: ${node.getText().slice(0, 160)}. ${hint}`, cause ? { cause } : undefined);
    this.node = node;
    this.reason = cause?.reason ?? reason;
    this.hint = hint;
  }
}
function fail(node: ast.Node, reason = "expected a compile-time constant"): never {
  throw new ConstantAdmissionError(node, reason);
}
function finite(node: ast.Node, v: number): number {
  return Number.isFinite(v) ? v : fail(node, "expected a finite numeric constant");
}
/** Source order proves completion only after proving the execution region.
 * A deferred body, namespace or another switch clause is not that region. */
function initializedBefore(decl: ast.VariableDeclaration, use: ast.Identifier): boolean {
  const list = decl.parent;
  if (
    !ast.isVariableDeclarationList(list) ||
    (list.flags & ast.NodeFlags.BlockScoped) !== ast.NodeFlags.Const ||
    (decl.flags & ast.NodeFlags.Ambient) !== 0 ||
    !ast.isVariableStatement(list.parent)
  ) {
    return false;
  }
  const statement = list.parent;
  const scope = statement.parent;
  if (
    !(
      ast.isSourceFile(scope) ||
      ast.isBlock(scope) ||
      ast.isModuleBlock(scope) ||
      ast.isCaseOrDefaultClause(scope)
    )
  ) {
    return false;
  }
  let child: ast.Node | undefined;
  for (let n: ast.Node | undefined = use; n; child = n, n = n.parent) {
    // Decorator expressions, computed keys and heritage run at definition.
    // Exempt only the immediate header edge: a callback inside a decorator,
    // method parameter/body, or instance initializer is still a different region.
    const immediateHeader =
      child !== undefined &&
      (ast.isDecorator(child) ||
        (ast.isComputedPropertyName(child) &&
          (ast.isMethodDeclaration(n) ||
            ast.isGetAccessorDeclaration(n) ||
            ast.isSetAccessorDeclaration(n)) &&
          n.name === child));
    const instanceInitializer =
      ast.isPropertyDeclaration(n) &&
      n.initializer === child &&
      !n.getModifiers()?.some((m) => m.kind === ast.SyntaxKind.StaticKeyword);
    if (
      ast.isSourceFile(n) ||
      ast.isModuleBlock(n) ||
      (ast.isFunctionLike(n) && !immediateHeader) ||
      instanceInitializer
    ) {
      return false;
    }
    if (n.parent === scope) {
      return n === statement ? decl.end <= use.getStart() : statement.end <= n.getStart();
    }
  }
  return false;
}

const binary = new Set<ast.SyntaxKind>([
  K.AmpersandAmpersandToken,
  K.BarBarToken,
  K.QuestionQuestionToken,
  K.EqualsEqualsEqualsToken,
  K.ExclamationEqualsEqualsToken,
  K.PlusToken,
  K.MinusToken,
  K.AsteriskToken,
  K.SlashToken,
  K.PercentToken,
  K.AsteriskAsteriskToken,
  K.LessThanToken,
  K.GreaterThanToken,
  K.LessThanEqualsToken,
  K.GreaterThanEqualsToken,
]);

/** Only a demanded, directly bound macro can suspend this AST-directed read.
 * No application call is ever run, regardless of its native return type. */
export function constantValue(
  checker: Checker,
  input: ast.Expression,
  proof?: {
    readonly demand: (node: ast.CallExpression) => void;
    readonly verifyAlias?: (declaration: ast.VariableDeclaration) => void;
  },
): Constant {
  const active = new Set<number>();
  // Cache only completed immutable aliases, in this one snapshot/read.
  const aliases = new Map<number, Atom>();
  let nodes = 0;
  function checked(node: ast.Expression): void {
    // A native recovery type can arrive via a suppressed type alias outside
    // this expression. It is not the ordinary, deliberately authored TS any.
    if (
      checker.getTypeAtLocation(node).isErrorType() ||
      checker.getContextualType(node)?.isErrorType()
    ) {
      throw new ConstantAdmissionError(
        node,
        "cannot certify data with a TypeScript error-recovery type",
        {
          hint: "Fix the type declaration before passing this value.",
        },
      );
    }
  }
  function binding(n: ast.Identifier, sym: NativeSymbol | undefined, depth: number): Atom {
    if (sym && checker.isUndefinedSymbol(sym)) {
      return undefined;
    }
    const decl = sym?.valueDeclaration?.resolve();
    if (
      !sym ||
      !decl ||
      !ast.isVariableDeclaration(decl) ||
      !ast.isIdentifier(decl.name) ||
      !decl.initializer ||
      active.has(sym.id) ||
      !initializedBefore(decl, n)
    ) {
      return fail(
        n,
        "expected a primitive constant whose completed initialization dominates this use",
      );
    }
    if (aliases.has(sym.id)) {
      return aliases.get(sym.id);
    }
    proof?.verifyAlias?.(decl);
    checked(decl.name);
    active.add(sym.id);
    try {
      const value = read(decl.initializer, depth + 1);
      if (!atom(value)) {
        return fail(n, "mutable object aliases are not compile-time constants");
      }
      aliases.set(sym.id, value);
      return value;
    } catch (error) {
      // A failed alias proof belongs at the supplied argument, not only at its
      // (possibly much earlier) initializer. A pending macro force is not a failure.
      if (error instanceof ConstantAdmissionError && error.node !== n) {
        throw new ConstantAdmissionError(
          n,
          "the binding's initializer is not an admissible compile-time constant (" +
            error.reason +
            ")",
          { cause: error },
        );
      }
      throw error;
    } finally {
      active.delete(sym.id);
    }
  }
  function read(n: ast.Expression, depth: number): Constant {
    if (depth > 128 || ++nodes > 65_536) {
      return fail(n, "constant expression exceeds the nesting or size budget");
    }
    const inner = (x: ast.Expression) => read(x, depth + 1);
    // Check only materialized nodes. A missing optional property or an arm
    // not visited by the lazy operators imposes no extra value dependency.
    checked(n);
    const nested = transparentOperand(n);
    if (nested) {
      return inner(nested);
    }
    if (ast.isNumericLiteral(n)) {
      return finite(n, Number(n.text));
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
      return binding(n, checker.getSymbolAtLocation(n), depth);
    }
    if (ast.isVoidExpression(n)) {
      let operand = n.expression;
      for (let i = depth; i < 128; i++) {
        const nested = transparentOperand(operand);
        if (!nested) {
          break;
        }
        operand = nested;
      }
      if (ast.isNumericLiteral(operand) && Number(operand.text) === 0) {
        return undefined;
      }
      return fail(n, "only void 0 is a compile-time constant");
    }
    if (ast.isArrayLiteralExpression(n)) {
      const invalid = n.elements.find((e) => ast.isOmittedExpression(e) || ast.isSpreadElement(e));
      if (invalid) {
        return fail(invalid, "constant arrays must be dense and contain no spreads");
      }
      return Object.freeze(n.elements.map(inner));
    }
    if (ast.isObjectLiteralExpression(n)) {
      const entries: [string, Constant][] = [];
      for (const p of n.properties) {
        if (
          ast.isShorthandPropertyAssignment(p) &&
          ast.isIdentifier(p.name) &&
          !p.objectAssignmentInitializer
        ) {
          checked(p.name);
          entries.push([
            p.name.text,
            binding(p.name, checker.getShorthandAssignmentValueSymbol(p), depth),
          ]);
          continue;
        }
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
      if (
        n.operator !== K.MinusToken &&
        n.operator !== K.PlusToken &&
        n.operator !== K.ExclamationToken
      ) {
        return fail(n);
      }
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
      }
      if (typeof v === "bigint" && n.operator === K.MinusToken) {
        return -v;
      }
      return fail(n);
    }
    if (ast.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (!binary.has(op)) {
        return fail(n);
      }
      const a = inner(n.left);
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
      if (op === K.EqualsEqualsEqualsToken || op === K.ExclamationEqualsEqualsToken) {
        if (!atom(a) || !atom(b)) {
          return fail(n, "only primitive constants can be compared for equality");
        }
        return op === K.EqualsEqualsEqualsToken ? a === b : a !== b;
      }
      if (typeof a === "string" && typeof b === "string" && op === K.PlusToken) {
        return a + b;
      }
      if (!numeric(a) || !numeric(b)) {
        return fail(n);
      }
      switch (op) {
        case K.LessThanToken:
          return a < b;
        case K.GreaterThanToken:
          return a > b;
        case K.LessThanEqualsToken:
          return a <= b;
        case K.GreaterThanEqualsToken:
          return a >= b;
      }
      if (typeof a !== "number" || typeof b !== "number") {
        return fail(n);
      }
      switch (op) {
        case K.PlusToken:
          return finite(n, a + b);
        case K.MinusToken:
          return finite(n, a - b);
        case K.AsteriskToken:
          return finite(n, a * b);
        case K.SlashToken:
          return finite(n, a / b);
        case K.PercentToken:
          return finite(n, a % b);
        case K.AsteriskAsteriskToken:
          return finite(n, a ** b);
      }
    }
    if (ast.isCallExpression(n)) {
      proof?.demand(n);
    }
    return fail(n);
  }
  return read(input, 0);
}
