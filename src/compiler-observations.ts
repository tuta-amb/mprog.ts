import * as ast from "typescript/ast";
import { type Checker, type Program, SymbolFlags, type Type } from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import {
  type Atom,
  inspectCapture,
  signatureResultFacts,
  typeFacts,
  UnprovedCaptureType,
} from "./capture-evidence.ts";
import type { CallableUse } from "./compiler-callable.ts";
import { namedTypeSite, PublishedFragments, type ReadPublication } from "./compiler-published.ts";
import { type Consumer, isConsumer, NativeSelections } from "./compiler-selection.ts";

function inferredFunction(n: ast.Node): n is ast.FunctionLikeDeclaration {
  return ast.isFunctionLikeDeclaration(n) && !!n.body && !("type" in n && n.type);
}
/** The native unused diagnostic must name the value that owns this function,
 * not a function expression's private self-name or an enclosing unused class. */
function functionBinding(n: ast.FunctionLikeDeclaration) {
  if (
    ast.isFunctionDeclaration(n) ||
    ast.isMethodDeclaration(n) ||
    ast.isGetAccessorDeclaration(n)
  ) {
    return n.name;
  }
  if (ast.isArrowFunction(n) || ast.isFunctionExpression(n)) {
    let value: ast.Expression = n;
    while (ast.isParenthesizedExpression(value.parent)) {
      value = value.parent;
    }
    const p = value.parent;
    if ((ast.isVariableDeclaration(p) || ast.isPropertyDeclaration(p)) && p.initializer === value) {
      return p.name;
    }
  }
}

// Export lists and renamed re-exports are native bindings, not just a
// modifier on the original declaration.
function exportedSymbols(source: ast.SourceFile, checker: Checker): ReadonlySet<number> {
  const module = checker.getSymbolAtLocation(source);
  return new Set(
    module
      ? checker
          .getExportsOfModule(module)
          .map((symbol) =>
            symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol).id : symbol.id,
          )
      : [],
  );
}

type Binding = (ast.VariableDeclaration | ast.BindingElement) & { readonly name: ast.Identifier };
function binding(n: ast.Node): n is Binding {
  return (
    (ast.isVariableDeclaration(n) || ast.isBindingElement(n)) &&
    !!n.name &&
    ast.isIdentifier(n.name)
  );
}
function publishedBinding(
  n: ast.Node,
  checker: Checker,
  symbols: ReadonlySet<number>,
): n is Binding {
  return binding(n) && symbols.has(checker.getSymbolAtLocation(n.name)?.id ?? -1);
}

type Observed =
  Consumer | ast.FunctionLikeDeclaration | Binding | ast.ExportAssignment | ast.DeclarationName;
interface Facts {
  readonly label: string;
  readonly atoms: Atom[];
  readonly selection?: string;
  readonly reified?: boolean;
}
function position(n: Observed) {
  if (ast.isDeclarationName(n)) {
    return n.getStart();
  }
  if (binding(n)) {
    return n.name.getStart();
  }
  if (ast.isExportAssignment(n)) {
    return n.getStart();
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

/** The native checker supplies the observations. Before the first macro in a
 * source file, remember its original consumers and inferred public types:
 * discarding syntax can change later control flow, not just an enclosing call.
 * Surviving tokens identify the same contexts after edits. Removed syntax
 * creates no obligation; new nested macro contexts are observed on demand. */
export class NativeObservations {
  readonly #seen = new Map<
    string,
    { readonly label: string; readonly atoms: string; readonly selection?: string }
  >();
  readonly #baselines = new Set<string>();
  readonly #skippedReturns = new Set<string>();
  readonly #erased = new Map<string, string>();
  readonly selections: NativeSelections;
  readonly #ledger: CaptureLedger;
  readonly #fragments: PublishedFragments;
  constructor(ledger: CaptureLedger) {
    this.#fragments = new PublishedFragments(ledger);
    this.#ledger = ledger;
    this.selections = new NativeSelections(ledger);
  }
  /** Only the successful native callable proof may carry a canonical
   * signature's identity to its synthetic, erased declaration. */
  preserveErasedCallable(use: CallableUse, declaration: ast.Node): void {
    const origin = this.#ledger.declarationOrigin(use.local, use.importStart);
    if (!origin) {
      throw new Error("Missing original import provenance for an erased callable");
    }
    this.#erased.set(
      JSON.stringify([origin.file, origin.offset, use.local.text]),
      this.#ledger.declarationId(declaration),
    );
  }
  #erasedAnchor(declaration: ast.Node): string | undefined {
    if (
      !ast.isFunctionTypeNode(declaration) ||
      !ast.isVariableDeclaration(declaration.parent) ||
      declaration.parent.type !== declaration ||
      !ast.isIdentifier(declaration.parent.name) ||
      declaration.parent.initializer
    ) {
      return;
    }
    const origin = this.#ledger.declarationOrigin(declaration);
    if (origin?.synthesized) {
      return this.#erased.get(
        JSON.stringify([origin.file, origin.offset, declaration.parent.name.text]),
      );
    }
  }
  #facts(n: Observed, checker: Checker): Facts | undefined {
    // Native anonymous type syntax can be reified by the proven result seal.
    // It has no declaration of its own to preserve. Named original overloads,
    // aliases and their type arguments still require their bound declarations.
    const anchor = (d: ast.Node): string => {
      const erased = this.#erasedAnchor(d);
      if (erased) {
        return erased;
      }
      if (ast.isObjectLiteralExpression(d) || ast.isTypeLiteralNode(d)) {
        // Native TS can serialize an inferred object as a type literal when
        // sealing a result. Neither spelling names a declaration family.
        return "structural:record";
      }
      if (ast.isFunctionTypeNode(d) || ast.isArrowFunction(d) || ast.isFunctionExpression(d)) {
        return "structural:callable";
      }
      if (ast.isConstructorTypeNode(d)) {
        return "structural:constructor";
      }
      if (
        (ast.isMethodDeclaration(d) && ast.isObjectLiteralExpression(d.parent)) ||
        (ast.isMethodSignatureDeclaration(d) && ast.isTypeLiteralNode(d.parent))
      ) {
        // Only an anonymous object's own method can acquire a signature
        // declaration during a checked result seal. Preserve the *selected*
        // member of an overload family, not just its name or return type.
        const symbol = checker.getSymbolAtLocation(d.name);
        const ordinal = symbol?.declarations.findIndex((h) => h.resolve() === d) ?? -1;
        if (symbol && ordinal >= 0) {
          return `structural:method:${symbol.name}:${ordinal}`;
        }
      }
      return this.#ledger.declarationId(d);
    };
    if (isConsumer(n)) {
      const facts = inspectCapture(n, checker, anchor);
      if (!facts) {
        return;
      }
      const signature = checker.getResolvedSignature(n);
      const declaration = signature.declaration?.resolve();
      const structural = declaration && anchor(declaration).startsWith("structural:");
      if (structural) {
        // A structural declaration anchor is not proof of the selected
        // callable shape. Read its actual instantiated native signature too.
        const types = signature
          .getParameters()
          .map((_, i) => checker.getParameterType(signature, i));
        facts.atoms.push(
          "structural return",
          ...typeFacts(checker.getReturnTypeOfSignature(signature), checker, anchor),
        );
        for (const type of types) {
          facts.atoms.push("structural parameter", ...typeFacts(type, checker, anchor));
        }
      }
      return {
        ...facts,
        selection:
          declaration &&
          (this.#erasedAnchor(declaration) ?? this.#ledger.declarationId(declaration)),
        // The comparison may ignore a changed structural *anchor* only when
        // native TS selected an actual expansion declaration. Switching two
        // unchanged authored methods with equal signatures is not reification.
        reified:
          declaration &&
          structural &&
          (this.#ledger.declarationOrigin(declaration)?.generation ?? 0) > 0,
      };
    }
    if (ast.isExportAssignment(n)) {
      const value = checker.getSymbolOfDeclaration(n);
      const target = value.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(value) : value;
      return {
        label: "published default type",
        atoms: typeFacts(checker.getTypeOfSymbol(target), checker, anchor),
      };
    }
    if (ast.isDeclarationName(n)) {
      const symbol = checker.getSymbolAtLocation(n);
      let type: Type;
      if (!symbol) {
        type = checker.getTypeAtLocation(n);
      } else if (symbol.flags & SymbolFlags.Value) {
        type = checker.getTypeOfSymbol(symbol);
      } else {
        type = checker.getDeclaredTypeOfSymbol(symbol);
      }
      return { label: "published declaration type", atoms: typeFacts(type, checker, anchor) };
    }
    if (binding(n)) {
      return {
        label: "exported inferred type",
        atoms: typeFacts(checker.getTypeAtLocation(n.name), checker, anchor),
      };
    }
    const signature = checker.getSignatureFromDeclaration(n);
    const atoms = signatureResultFacts(signature, checker, anchor);
    return { label: "inferred return type or narrowing", atoms };
  }
  #observe(file: string, node: Observed, checker: Checker, mode: "record" | "repeat" | "final") {
    const key = this.#ledger.declarationId(node, position(node));
    const expected = this.#seen.get(key);
    if (
      this.#skippedReturns.has(key) ||
      (mode === "record" && expected) ||
      (mode === "final" && !expected)
    ) {
      return;
    }
    const facts = this.#facts(node, checker);
    if (!facts) {
      return;
    }
    const atoms = JSON.stringify(facts.atoms);
    if (!expected) {
      this.#seen.set(key, { label: facts.label, atoms, selection: facts.selection });
    } else if (
      atoms !== expected.atoms ||
      (expected.selection !== facts.selection && !facts.reified)
    ) {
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
    scope: { readonly start: number; readonly end: number } | undefined,
    published: ReadPublication,
    program: Program,
    isSyntax: (call: ast.CallExpression, index: number) => boolean,
  ) {
    const originals = [...calls];
    if (!originals.length) {
      return;
    }
    const exports = exportedSymbols(originals[0].getSourceFile(), checker);
    if (!scope && !this.#baselines.has(file)) {
      this.#baselines.add(file);
      const macroCalls = new Set<ast.Node>(originals);
      const syntax = new Set<ast.Node>(
        originals.flatMap((call) => call.arguments.filter((_arg, i) => isSyntax(call, i))),
      );
      const visible = published(originals[0].getSourceFile(), exports);
      if (!visible) {
        const at = this.#ledger.origin(file, originals[0].getStart());
        throw new Error(
          `${at.file}:${at.line}:${at.column}: Cannot verify this module's native published declarations.`,
        );
      }
      this.#fragments.remember(file, visible);
      for (const name of visible.names) {
        const owner = name.parent;
        if (binding(owner)) {
          if (
            !ast.isVariableDeclaration(owner) ||
            !owner.initializer ||
            !macroCalls.has(owner.initializer)
          ) {
            this.#observe(file, owner, checker, "record");
          }
        } else {
          this.#observe(file, name, checker, "record");
        }
      }
      // The checker already knows which local values have no references.
      // Its suggestion is evidence, not an error or a compiler option. Only
      // omit the inferred return at that exact unpublished declaration; calls
      // and all other native facts in its body are still visited normally.
      let unread: ReadonlyMap<number, number> | undefined;
      const source = originals[0].getSourceFile();
      const visit = (node: ast.Node, suspended = false) => {
        if (inferredFunction(node)) {
          const name = functionBinding(node);
          if (
            name &&
            (ast.isIdentifier(name) || ast.isPrivateIdentifier(name)) &&
            !visible.names.has(name)
          ) {
            unread ??= new Map(
              program
                .getSuggestionDiagnostics(source.fileName)
                .filter((d) => d.code === 6133 && d.fileName === source.fileName)
                .map((d) => [d.pos, d.end]),
            );
            if (
              unread.get(name.getStart()) === name.end &&
              checker
                .getSymbolAtLocation(name)
                ?.declarations.some((d) => d.resolve() === name.parent)
            ) {
              this.#skippedReturns.add(this.#ledger.declarationId(node, position(node)));
            }
          }
          try {
            this.#observe(file, node, checker, "record");
          } catch (error) {
            // The captured syntax ledger, not this whole-file scan, demands
            // an unprovable literal return if that exact syntax is ever emitted.
            if (
              !(error instanceof UnprovedCaptureType) ||
              !suspended ||
              !(ast.isArrowFunction(node) || ast.isFunctionExpression(node))
            ) {
              throw error;
            }
            this.#skippedReturns.add(this.#ledger.declarationId(node, position(node)));
          }
        } else if (isConsumer(node) || ast.isExportAssignment(node)) {
          this.#observe(file, node, checker, "record");
        }
        node.forEachChild((child) => visit(child, suspended || syntax.has(child)));
      };
      visit(source);
    }
    for (const call of originals) {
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
        } else if (!owner && publishedBinding(n, checker, exports) && n.initializer !== call) {
          this.#observe(file, n, checker, "record");
        }
      }
    }
  }
  verify(file: string, source: ast.SourceFile, checker: Checker, published: ReadPublication) {
    if (!this.#seen.size) {
      return;
    }
    const visit = (n: ast.Node) => {
      // Prefer actual body consumers and inferred narrowing over a secondary
      // change in the containing function's whole published signature.
      n.forEachChild(visit);
      if (namedTypeSite(n) && inferredFunction(n.parent)) {
        return; // Its children's native observations were not delayed.
      }
      if (
        isConsumer(n) ||
        inferredFunction(n) ||
        binding(n) ||
        ast.isExportAssignment(n) ||
        namedTypeSite(n)
      ) {
        this.#observe(file, n, checker, "final");
      }
      if (inferredFunction(n) && "name" in n && n.name && namedTypeSite(n.name)) {
        this.#observe(file, n.name, checker, "final");
      }
    };
    visit(source);
    this.#fragments.verify(file, () => published(source, exportedSymbols(source, checker)));
  }
}
