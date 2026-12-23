import * as ast from "typescript/ast";
import {
  type Checker,
  SignatureKind,
  type Snapshot,
  SymbolFlags,
  type Type,
} from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import { type Atom, inspectCapture, typeFacts } from "./capture-evidence.ts";
import type { CallableUse } from "./compiler-callable.ts";
import { namedTypeSite, PublishedFragments, type ReadPublication } from "./compiler-published.ts";
import type { PendingResult } from "./compiler-result-stack.ts";
import { firstProject } from "./native-project.ts";

type Consumer = ast.CallExpression | ast.NewExpression | ast.TaggedTemplateExpression;
const isConsumer = (n: ast.Node): n is Consumer =>
  ast.isCallExpression(n) || ast.isNewExpression(n) || ast.isTaggedTemplateExpression(n);

/** Only callable declarations owned by an actual anonymous object literal.
 * A field remains a field; this does not equate its variance with a method. */
function callableOwner(declaration: ast.Node) {
  let member: ast.Node = declaration;
  if (ast.isArrowFunction(declaration) || ast.isFunctionExpression(declaration)) {
    if (
      !ast.isPropertyAssignment(declaration.parent) ||
      declaration.parent.initializer !== declaration
    ) {
      return;
    }
    member = declaration.parent;
  } else if (!ast.isMethodDeclaration(declaration)) {
    return;
  }
  return ast.isObjectLiteralExpression(member.parent) ? member.parent : undefined;
}

function inferredFunction(n: ast.Node): n is ast.FunctionLikeDeclaration {
  return ast.isFunctionLikeDeclaration(n) && !!n.body && !("type" in n && n.type);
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
  readonly #erased = new Map<string, string>();
  readonly #receivers = new Map<string, ReadonlySet<string>>();
  readonly #deferredMethods = new Map<string, string>();
  readonly #ledger: CaptureLedger;
  readonly #fragments: PublishedFragments;
  constructor(ledger: CaptureLedger) {
    this.#fragments = new PublishedFragments(ledger);
    this.#ledger = ledger;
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
  /** A genuine copied operand has both original UTF-16 boundaries. Merely
   * sharing a generated call-site anchor is not evidence of syntax identity. */
  #receiverKey(node: ast.Node) {
    const start = this.#ledger.declarationOrigin(node);
    const end = this.#ledger.declarationOrigin(node, node.end - 1);
    if (!start || !end || start.synthesized || end.synthesized || start.file !== end.file) {
      return;
    }
    return JSON.stringify([start.file, start.offset, end.offset, node.kind]);
  }

  /** Remember native method declarations of actual authored argument types,
   * before a previous expansion can erase a flow-changing assignment. Only
   * object-literal callable members are eligible for structural-result reification. */
  recordReceivers(calls: Iterable<ast.CallExpression>, checker: Checker): void {
    for (const call of calls) {
      for (const arg of call.arguments) {
        const origin = this.#ledger.declarationOrigin(arg);
        const key = origin?.generation === 0 && this.#receiverKey(arg);
        if (!key || this.#receivers.has(key)) {
          continue;
        }
        const type = checker.getTypeAtLocation(arg);
        const owner = type.getSymbol()?.declarations;
        const methods = new Set<string>();
        this.#receivers.set(key, methods);
        if (!owner?.some((h) => h.kind === ast.SyntaxKind.ObjectLiteralExpression)) {
          continue;
        }
        for (const property of checker.getPropertiesOfType(type)) {
          const member = checker.getTypeOfPropertyOfType(type, property.name);
          if (!member) {
            continue;
          }
          for (const sig of checker.getSignaturesOfType(member, SignatureKind.Call)) {
            const d = sig.declaration?.resolve();
            const container = d && callableOwner(d);
            if (d && container && owner.some((h) => h.resolve() === container)) {
              methods.add(this.#ledger.declarationId(d));
            }
          }
        }
      }
    }
  }

  #immutableReceiver(call: Consumer, checker: Checker) {
    const callee = ast.isTaggedTemplateExpression(call) ? call.tag : call.expression;
    if (!(ast.isPropertyAccessExpression(callee) || ast.isElementAccessExpression(callee))) {
      return;
    }
    let receiver = callee.expression;
    while (ast.isParenthesizedExpression(receiver)) {
      receiver = receiver.expression;
    }
    if (!ast.isIdentifier(receiver)) {
      return;
    }
    const symbol = checker.getSymbolAtLocation(receiver);
    const declaration = symbol?.declarations.length === 1 && symbol.declarations[0].resolve();
    if (
      declaration &&
      ast.isVariableDeclaration(declaration) &&
      ast.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ast.NodeFlags.Const &&
      declaration.initializer
    ) {
      return declaration;
    }
  }
  #deferredKey(node: Consumer, receiver: string, at: number) {
    const origin = this.#ledger.declarationOrigin(node, at);
    // A copied authored consumer may have a new occurrence identity, but
    // still denotes the same immutable receiver. Don't conflate that read
    // with another const declaration or a merely same-spelled method.
    const consumer =
      origin && !origin.synthesized
        ? [node.kind, origin.file, origin.offset]
        : this.#ledger.declarationId(node, at);
    return JSON.stringify([consumer, receiver]);
  }
  /** Examine the uncast captured receiver in a separate native program. The
   * real result seal still governs the published ABI. We only compare an
   * originally selected authored callable if it belonged to the
   * actual copied argument, not a different intentional result or newly
   * generated object. No user code or alternative checker executes here. */
  verifyReceiver(
    proof: PendingResult,
    source: ast.SourceFile,
    operand: ast.Expression,
    open: (overlays: ReadonlyMap<string, string>) => Snapshot,
  ): void {
    let methods: ReadonlySet<string> | undefined;
    for (let current = operand; ; current = current.expression) {
      const key = this.#receiverKey(current);
      methods = key ? this.#receivers.get(key) : undefined;
      if (methods || !ast.isParenthesizedExpression(current)) {
        break;
      }
    }
    if (
      !methods?.size ||
      ![...this.#seen.values()].some((f) => f.selection && methods.has(f.selection))
    ) {
      return;
    }
    const { start, end } = proof;
    const body = source.text.slice(proof.operand.start, proof.operand.end);
    const unsealed = `${source.text.slice(0, start)}(${body})${source.text.slice(end)}`;
    const nextEnd = start + body.length + 2;
    function oldPosition(position: number) {
      if (position <= start) {
        return position;
      }
      if (position >= nextEnd) {
        return position + end - nextEnd;
      }
      if (position === nextEnd - 1) {
        return proof.end - 1;
      }
      return proof.operand.start + position - start - 1;
    }
    using view = open(new Map([[source.fileName, unsealed]]));
    const { program, checker } = firstProject(view);
    const candidate = program.getSourceFile(source.fileName);
    if (!candidate) {
      throw new Error("Missing unsealed native receiver evidence");
    }
    const identity = (node: ast.Node, position = node.getStart()) =>
      this.#ledger.declarationId(
        node,
        node.getSourceFile() === candidate ? oldPosition(position) : position,
      );

    const containsOperand = (node: ast.Node) => node.getStart() <= start && nextEnd <= node.end;
    const usesOperand = (call: Consumer) => {
      const callee = ast.isTaggedTemplateExpression(call) ? call.tag : call.expression;
      if (containsOperand(callee)) {
        return { direct: true } as const;
      }
      // A native immutable variable may carry the same result to a later
      // method call. Do not follow arbitrary assignment/data flow here.
      const receiver = this.#immutableReceiver(call, checker);
      if (
        receiver?.initializer &&
        receiver.getSourceFile() === candidate &&
        containsOperand(receiver.initializer)
      ) {
        return { direct: false, receiver: identity(receiver) } as const;
      }
    };
    const visit = (node: ast.Node) => {
      const use = isConsumer(node) && usesOperand(node);
      if (use && isConsumer(node)) {
        const expected = this.#seen.get(identity(node, position(node)))?.selection;
        if (expected && methods.has(expected)) {
          const selected = checker.getResolvedSignature(node).declaration?.resolve();
          if (selected && callableOwner(selected)) {
            const location =
              selected.getSourceFile() === candidate
                ? oldPosition(selected.getStart())
                : selected.getStart();
            const authored = this.#ledger.declarationOrigin(selected, location);
            if (
              authored &&
              !authored.synthesized &&
              authored.generation === 0 &&
              identity(selected) !== expected
            ) {
              if (use.direct) {
                const at = this.#ledger.origin(proof.file, oldPosition(node.getStart()));
                throw new Error(
                  `${at.file}:${at.line}:${at.column}: Macro expansion changed this selected native method or callable member before result sealing; its original declaration must survive expansion.`,
                );
              }
              // This later consumer may itself be unused syntax. A proof of
              // the immutable receiver's changed selection creates an
              // obligation only if the consumer survives all demands.
              this.#deferredMethods.set(
                this.#deferredKey(node, use.receiver, oldPosition(position(node))),
                expected,
              );
            }
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(candidate);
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
    if (mode === "final" && isConsumer(node)) {
      const receiver = this.#immutableReceiver(node, checker);
      if (receiver) {
        const deferred = this.#deferredMethods.get(
          this.#deferredKey(node, this.#ledger.declarationId(receiver), position(node)),
        );
        if (deferred) {
          const actual = checker.getResolvedSignature(node).declaration?.resolve();
          if (!actual || this.#ledger.declarationId(actual) !== deferred) {
            const at = this.#ledger.origin(file, node.getStart());
            throw new Error(
              `${at.file}:${at.line}:${at.column}: Macro expansion changed this selected native method or callable member before result sealing; its original declaration must survive expansion.`,
            );
          }
        }
      }
    }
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
  ) {
    const originals = [...calls];
    if (!originals.length) {
      return;
    }
    const exports = exportedSymbols(originals[0].getSourceFile(), checker);
    if (!scope && !this.#baselines.has(file)) {
      this.#baselines.add(file);
      const macroCalls = new Set<ast.Node>(originals);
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
      const visit = (node: ast.Node) => {
        if (isConsumer(node) || inferredFunction(node) || ast.isExportAssignment(node)) {
          this.#observe(file, node, checker, "record");
        }
        node.forEachChild(visit);
      };
      visit(originals[0].getSourceFile());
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
      // Prefer the exact changed overload to a secondary change in its export.
      n.forEachChild(visit);
      if (
        isConsumer(n) ||
        inferredFunction(n) ||
        binding(n) ||
        ast.isExportAssignment(n) ||
        namedTypeSite(n)
      ) {
        this.#observe(file, n, checker, "final");
      }
    };
    visit(source);
    this.#fragments.verify(file, () => published(source, exportedSymbols(source, checker)));
  }
}
