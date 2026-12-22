import * as ast from "typescript/ast";
import type { Checker } from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import { constantValue } from "./compiler-constants.ts";
import type { PreparedMacroModule } from "./compiler-types.ts";
import { captureExpression } from "./runtime.ts";

/** Resolved once in this snapshot. A source spelling is never an application key. */
export interface MacroApplication {
  readonly node: ast.CallExpression;
  readonly imp: { readonly name: string; readonly module: string };
}
interface Ready {
  readonly call: MacroApplication;
  readonly module: PreparedMacroModule;
  readonly args: readonly unknown[];
  readonly strictChild: boolean;
}

class NeedsChild {
  readonly call: MacroApplication;
  constructor(call: MacroApplication) {
    this.call = call;
  }
}

/** Follow only the strict data operations the constant reader actually visits.
 * An input under a syntax formal is not traversed or executed. Its original
 * native bindings are captured only when this invocation is ready to run. */
export function nextInvocation(
  root: MacroApplication,
  calls: ReadonlyMap<ast.CallExpression, MacroApplication>,
  modules: ReadonlyMap<string, PreparedMacroModule>,
  checker: Checker,
  file: string,
  ledger: CaptureLedger,
  verifyAlias?: (declaration: ast.VariableDeclaration) => void,
): Ready {
  const active = new Set<ast.CallExpression>();
  let call = root;
  while (true) {
    const { node, imp } = call;
    if (active.has(node)) {
      throw new Error("Cyclic demand for " + imp.name);
    }
    active.add(node);
    const module = modules.get(imp.module);
    if (!module || !Object.hasOwn(module.typeParams, imp.name)) {
      throw new Error("Unknown macro " + imp.name + " in " + imp.module);
    }
    const parameters = module.parameters[imp.name];
    const args: unknown[] = [];
    const suspended: number[] = [];
    try {
      for (const [i, expr] of node.arguments.entries()) {
        // Rest syntax parameters do not exist in the definition contract.
        if (parameters[i]?.mode === "syntax") {
          suspended.push(i);
        } else {
          args[i] = constantValue(checker, expr, {
            verifyAlias,
            demand(dependency) {
              const resolved = calls.get(dependency);
              if (resolved) {
                throw new NeedsChild(resolved);
              }
            },
          });
        }
      }
    } catch (error) {
      if (!(error instanceof NeedsChild)) {
        throw error;
      }
      call = error.call;
      continue;
    }
    for (const i of suspended) {
      args[i] = captureExpression(ledger.capture(file, node.arguments[i], checker));
    }
    return { call, module, args, strictChild: call !== root };
  }
}

/** A direct macro call produces a value, not an ECMAScript Reference.
 * Most consumer contexts already perform GetValue; these distinguish the two. */
export function needsValueBoundary(call: ast.CallExpression): boolean {
  let n: ast.Expression = call;
  while (n.parent) {
    const p = n.parent;
    if (
      (ast.isParenthesizedExpression(p) ||
        ast.isAsExpression(p) ||
        ast.isNonNullExpression(p) ||
        ast.isTypeAssertion(p) ||
        ast.isExpressionWithTypeArguments(p) ||
        ast.isSatisfiesExpression(p)) &&
      p.expression === n
    ) {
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
