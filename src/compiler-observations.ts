import * as ast from "typescript/ast";
import type { Checker } from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import { inspectCapture, typeFacts } from "./capture-evidence.ts";

type Consumer = ast.CallExpression | ast.NewExpression | ast.TaggedTemplateExpression;
const isConsumer = (n: ast.Node): n is Consumer =>
  ast.isCallExpression(n) || ast.isNewExpression(n) || ast.isTaggedTemplateExpression(n);

function inferredFunction(n: ast.Node): n is ast.FunctionLikeDeclaration {
  return ast.isFunctionLikeDeclaration(n) && !!n.body && !("type" in n && n.type);
}
function exportedVariable(n: ast.Node): n is ast.VariableDeclaration {
  return (
    ast.isVariableDeclaration(n) &&
    !n.type &&
    !!n.initializer &&
    ast.isIdentifier(n.name) &&
    ast.isVariableDeclarationList(n.parent) &&
    ast.isVariableStatement(n.parent.parent) &&
    !!n.parent.parent.modifiers?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword)
  );
}

type Observed = Consumer | ast.FunctionLikeDeclaration | ast.VariableDeclaration;
function position(n: Observed) {
  if (ast.isVariableDeclaration(n)) {
    return n.name.getStart();
  }
  if (ast.isArrowFunction(n)) {
    return n.equalsGreaterThanToken.getStart();
  }
  if (ast.isFunctionLikeDeclaration(n)) {
    return ("name" in n && n.name ? n.name : n).getStart();
  }
  // The closing delimiter survives even when an expansion replaces the callee.
  return ast.isNewExpression(n) ? n.getStart() : n.end - 1;
}

/** Remembers only native contexts directly enclosing an actual macro, not a
 * serialization of program types. Their surviving tokens identify the same
 * application, declaration or function after editing. Removed syntax creates
 * no obligation. The native checker decides overloads, instantiations and CFA. */
export class NativeObservations {
  readonly #seen = new Map<string, { readonly label: string; readonly atoms: string }>();
  readonly #ledger: CaptureLedger;
  constructor(ledger: CaptureLedger) {
    this.#ledger = ledger;
  }
  #facts(n: Observed, checker: Checker) {
    // Native anonymous type syntax can be reified by the proven result seal.
    // It has no declaration of its own to preserve. Named original overloads,
    // aliases and their type arguments still require their bound declarations.
    const anchor = (d: ast.Node) =>
      ast.isTypeLiteralNode(d) || ast.isFunctionTypeNode(d) || ast.isConstructorTypeNode(d)
        ? `structural:${d.kind}`
        : this.#ledger.declarationId(d);
    if (isConsumer(n)) {
      return inspectCapture(n, checker, anchor);
    }
    if (ast.isVariableDeclaration(n)) {
      return {
        label: "exported inferred type",
        atoms: typeFacts(checker.getTypeAtLocation(n.name), checker, anchor),
      };
    }
    const signature = checker.getSignatureFromDeclaration(n);
    const predicate = checker.getTypePredicateOfSignature(signature);
    const atoms = typeFacts(checker.getReturnTypeOfSignature(signature), checker, anchor);
    if (predicate) {
      atoms.push("predicate", String(predicate.kind), String(predicate.parameterIndex));
      if (predicate.type) {
        atoms.push(...typeFacts(predicate.type, checker, anchor));
      }
    }
    return { label: "inferred return type or narrowing", atoms };
  }
  #observe(file: string, node: Observed, checker: Checker, mode: "record" | "repeat" | "final") {
    const key = this.#ledger.declarationId(node, position(node));
    const expected = this.#seen.get(key);
    if ((mode === "record" && expected) || (mode === "final" && !expected)) {
      return;
    }
    const facts = this.#facts(node, checker);
    if (!facts) {
      return;
    }
    const atoms = JSON.stringify(facts.atoms);
    if (!expected) {
      this.#seen.set(key, { label: facts.label, atoms });
    } else if (atoms !== expected.atoms) {
      const at = this.#ledger.origin(file, node.getStart());
      throw new Error(
        `${at.file}:${at.line}:${at.column}: Macro expansion changed this ${expected.label}; its public TypeScript behavior must survive expansion.`,
      );
    }
  }
  record(
    file: string,
    calls: Iterable<ast.CallExpression>,
    checker: Checker,
    scope?: { readonly start: number; readonly end: number },
  ) {
    for (const call of calls) {
      // A previous, separately expanded call may change this still-original
      // application's inference. Catch that before invoking its builder.
      this.#observe(file, call, checker, "repeat");
      let owner = false;
      for (let n: ast.Node | undefined = call.parent; n; n = n.parent) {
        if (scope && (n.getStart() < scope.start || n.end > scope.end)) {
          break;
        }
        if (isConsumer(n)) {
          this.#observe(file, n, checker, "record");
        } else if (ast.isFunctionLikeDeclaration(n) && n.body) {
          if (!owner && inferredFunction(n)) {
            this.#observe(file, n, checker, "record");
          }
          owner = true;
        } else if (!owner && exportedVariable(n) && n.initializer !== call) {
          this.#observe(file, n, checker, "record");
        }
      }
    }
  }
  verify(file: string, source: ast.SourceFile, checker: Checker) {
    if (!this.#seen.size) {
      return;
    }
    const visit = (n: ast.Node) => {
      // Prefer the exact changed overload to a secondary change in its export.
      n.forEachChild(visit);
      if (isConsumer(n) || inferredFunction(n) || exportedVariable(n)) {
        this.#observe(file, n, checker, "final");
      }
    };
    visit(source);
  }
}
