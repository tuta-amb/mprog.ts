import type * as ast from "typescript/ast";
import type { Checker } from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import type {
  CapturedExpression,
  InlineCallableWitness,
  RetainedQuoteContext,
} from "./capture-types.ts";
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
  readonly captures: ReadonlyMap<number, CapturedExpression>;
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
  contexts: readonly RetainedQuoteContext[] = [],
  inlineCallable?: (call: ast.CallExpression, index: number) => InlineCallableWitness | undefined,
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
    const captures = new Map<number, CapturedExpression>();
    for (const i of suspended) {
      const token = ledger.capture(
        file,
        node.arguments[i],
        checker,
        false,
        contexts,
        inlineCallable?.(node, i),
      );
      captures.set(i, token);
      args[i] = captureExpression(token);
    }
    return { call, module, args, captures, strictChild: call !== root };
  }
}
