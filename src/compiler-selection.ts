import * as ast from "typescript/ast";
import {
  type Checker,
  type Diagnostic,
  type Program,
  SignatureKind,
  type Snapshot,
  SymbolFlags,
} from "typescript/sync";
import type { CaptureLedger } from "./capture.ts";
import { inspectCapture, typeFacts } from "./capture-evidence.ts";
import { unsuppressedText } from "./compiler-proof.ts";
import { firstProject, type ProjectSelector } from "./native-project.ts";

export type Consumer = ast.CallExpression | ast.NewExpression | ast.TaggedTemplateExpression;
export const isConsumer = (n: ast.Node): n is Consumer =>
  ast.isCallExpression(n) || ast.isNewExpression(n) || ast.isTaggedTemplateExpression(n);
const position = (n: Consumer) => (ast.isNewExpression(n) ? n.getStart() : n.end - 1);

function owner(declaration: ast.Node) {
  let member = declaration;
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
function variable(value: ast.Expression, checker: Checker) {
  let expr = value;
  while (ast.isParenthesizedExpression(expr)) {
    expr = expr.expression;
  }
  if (!ast.isIdentifier(expr)) {
    return;
  }
  const declarations = checker.getSymbolAtLocation(expr)?.declarations;
  const d = declarations?.length === 1 && declarations[0].resolve();
  if (
    d &&
    ast.isVariableDeclaration(d) &&
    ast.isIdentifier(d.name) &&
    ast.isVariableDeclarationList(d.parent) &&
    d.initializer
  ) {
    return d;
  }
}
interface Insertion {
  readonly at: number;
  readonly text: string;
}
function receiverBase(value: ast.Expression) {
  let n = value;
  while (
    ast.isParenthesizedExpression(n) ||
    ast.isPropertyAccessExpression(n) ||
    ast.isElementAccessExpression(n)
  ) {
    n = n.expression;
  }
  return n;
}
/** Ask native CFA which initializer or later assignment really reached the
 * read. Only split an unannotated standalone `let x = earlierLexicalName`.
 * This pure, distinct, already initialized lexical read cannot observe x's
 * TDZ. No pattern, self-reference, call, getter, declaration list or for-head.
 * A proof-only evolving local must resolve back to the original *authored*
 * signature without native errors; an unknown or fallback is not a success. */
function evolvingLets(call: Consumer, checker: Checker): Insertion[] {
  const callee = ast.isTaggedTemplateExpression(call) ? call.tag : call.expression;
  if (!(ast.isPropertyAccessExpression(callee) || ast.isElementAccessExpression(callee))) {
    return [];
  }
  const seen = new Set<ast.VariableDeclaration>();
  const edits: Insertion[] = [];
  for (
    let d = variable(receiverBase(callee.expression), checker);
    d?.initializer && !seen.has(d);
  ) {
    seen.add(d);
    const kind = d.parent.flags & ast.NodeFlags.BlockScoped;
    // Looking *through* a const property read only locates a possible let:
    // never split a getter, computed index or other non-lexical initializer.
    const source = variable(
      kind === ast.NodeFlags.Const ? receiverBase(d.initializer) : d.initializer,
      checker,
    );
    const statement = d.parent.parent;
    if (
      !source ||
      source === d ||
      source.getSourceFile() !== call.getSourceFile() ||
      d.getSourceFile() !== call.getSourceFile()
    ) {
      break;
    }
    if (kind === ast.NodeFlags.Let) {
      if (
        d.type ||
        d.exclamationToken ||
        !ast.isVariableDeclarationList(d.parent) ||
        d.parent.declarations.length !== 1 ||
        !ast.isVariableStatement(statement) ||
        statement.modifiers?.length ||
        !(
          ast.isSourceFile(statement.parent) ||
          ast.isBlock(statement.parent) ||
          ast.isModuleBlock(statement.parent)
        ) ||
        !ast.isVariableStatement(source.parent.parent) ||
        source.parent.parent.parent !== statement.parent ||
        source.parent.parent.end > statement.getStart() ||
        ![ast.NodeFlags.Const, ast.NodeFlags.Let].includes(
          source.parent.flags & ast.NodeFlags.BlockScoped,
        )
      ) {
        break;
      }
      edits.push({ at: d.name.end, text: `; ${d.name.getText()}` });
    } else if (kind !== ast.NodeFlags.Const) {
      break;
    }
    d = source;
  }
  return edits.sort((a, b) => a.at - b.at);
}
function containingCall(
  source: ast.SourceFile,
  original: Consumer,
  forward: (pos: number) => number,
) {
  const start = forward(original.getStart());
  const end = forward(original.end);
  for (
    let node: ast.Node | undefined = ast.getTokenAtPosition(source, forward(position(original)));
    node;
    node = node.parent
  ) {
    if (
      isConsumer(node) &&
      node.kind === original.kind &&
      node.getStart() === start &&
      node.end === end
    ) {
      return node;
    }
  }
}

/** Only blank the type side of the selected compiler-issued assertion.
 * Keep every UTF-16 offset and newline, even in an astral property name. */
function blankSeal(views: Map<string, string>, cast: ast.AsExpression) {
  const source = cast.getSourceFile();
  const text = views.get(source.fileName) ?? source.text;
  const start = cast.expression.end;
  const body = text.slice(start, cast.end);
  const blank = body.replace(/[^\r\n\u2028\u2029]+/gu, (s) => " ".repeat(s.length));
  if (body === blank) {
    return false;
  }
  views.set(source.fileName, text.slice(0, start) + blank + text.slice(cast.end));
  return true;
}

type Native = ReturnType<typeof firstProject>;
type Open = (views: ReadonlyMap<string, string>) => Snapshot;

/** A proof must not manufacture or hide a native error. Existing ordinary
 * suppressions outside the proof are allowed: compare diagnostics and their
 * related declarations at the same real offsets instead of demanding zero
 * errors from the whole unsuppressed application. */
function sameDiagnostics(
  before: readonly Diagnostic[],
  after: readonly Diagnostic[],
  offset: (file: string, n: number) => number,
) {
  if (before.length !== after.length) {
    return false;
  }
  const key = (d: Diagnostic, moved: boolean): string =>
    JSON.stringify([
      d.fileName,
      d.fileName && moved ? offset(d.fileName, d.pos) : d.pos,
      d.fileName && moved ? offset(d.fileName, d.end) : d.end,
      d.source,
      d.category,
      d.code,
      d.text,
      d.messageChain?.map((x) => key(x, moved)),
      d.relatedInformation?.map((x) => key(x, moved)),
    ]);
  const first = before.map((d) => key(d, true)).sort();
  const second = after.map((d) => key(d, false)).sort();
  return first.every((value, index) => value === second[index]);
}

/** Mutable flow may silently collapse two structurally identical object types
 * to the first declaration. A *fresh check-only unique symbol* on the expected
 * owner must be a definite native property at the actual read. Neither JS nor
 * a published type gets a marker. If it perturbs native overloads, type
 * arguments or authored type computations, it is not evidence. */
function definiteOwner(
  base: Native,
  call: Consumer,
  method: ast.Node,
  views: ReadonlyMap<string, string>,
  open: Open,
  sources: readonly string[],
  select: ProjectSelector,
) {
  const object = owner(method);
  if (!object) {
    return false;
  }
  const file = object.getSourceFile();
  const start = object.getStart() + 1;
  const occupied = new Set(
    base.checker
      .getSymbolsInScope(
        object,
        SymbolFlags.Value | SymbolFlags.Type | SymbolFlags.Namespace | SymbolFlags.Alias,
      )
      .map((sym) => sym.name),
  );
  let key = "__mprog_selection_origin";
  while (occupied.has(key)) {
    key += "_";
  }
  const field = `[${key}]: true as const, `;
  const next = `${file.text.slice(0, start) + field + file.text.slice(start)}\ndeclare const ${key}: unique symbol;\n`;
  using tagged = open(new Map(views).set(file.fileName, next));
  const proof = select(tagged);
  const offset = (path: string, n: number) =>
    n + (path === file.fileName && n >= start ? field.length : 0);
  if (
    !sameDiagnostics(
      base.program.getSemanticDiagnostics(),
      proof.program.getSemanticDiagnostics(),
      offset,
    )
  ) {
    return false;
  }
  const sf = proof.program.getSourceFile(call.getSourceFile().fileName);
  const checked = sf && containingCall(sf, call, (n) => offset(sf.fileName, n));
  if (!checked) {
    return false;
  }
  const c = ast.isTaggedTemplateExpression(checked) ? checked.tag : checked.expression;
  if (!(ast.isPropertyAccessExpression(c) || ast.isElementAccessExpression(c))) {
    return false;
  }
  const d = proof.checker.getResolvedSignature(checked).declaration?.resolve();
  if (
    !d ||
    d.kind !== method.kind ||
    d.getSourceFile().fileName !== file.fileName ||
    d.getStart() !== offset(file.fileName, method.getStart())
  ) {
    return false;
  }
  const receiver = proof.checker.getTypeAtLocation(c.expression);
  const known = proof.checker.getPropertiesOfType(receiver).some(
    (p) =>
      !(p.flags & SymbolFlags.Optional) &&
      p.declarations.length === 1 &&
      p.declarations.some((h) => {
        const declaration = h.resolve();
        return (
          declaration &&
          declaration.getSourceFile().fileName === file.fileName &&
          declaration.getStart() === start &&
          ast.isPropertyAssignment(declaration) &&
          ast.isComputedPropertyName(declaration.name)
        );
      }),
  );
  if (!known) {
    return false;
  }
  // The tag is not allowed to select a new overload or change the answer
  // of a type-level operation (notably keyof). Compare native observations,
  // not identifiers or an interpreted TypeScript subset.
  for (const path of sources) {
    const original = base.program.getSourceFile(path);
    const marked = proof.program.getSourceFile(path);
    if (!original || !marked) {
      return false;
    }
    const facts = (source: ast.SourceFile, checker: Checker, added: boolean) => {
      const rows: unknown[] = [];
      const anchor = (n: ast.Node) =>
        JSON.stringify([
          n.getSourceFile().fileName,
          n.kind,
          added ? n.getStart() : offset(n.getSourceFile().fileName, n.getStart()),
        ]);
      const visit = (n: ast.Node) => {
        if (
          added &&
          path === file.fileName &&
          ((start <= n.getStart() && n.end <= start + field.length) ||
            n.getStart() >= file.text.length + field.length)
        ) {
          return;
        }
        if (isConsumer(n)) {
          const sig = checker.getResolvedSignature(n);
          rows.push([
            inspectCapture(n, checker, anchor)?.atoms,
            typeFacts(checker.getReturnTypeOfSignature(sig), checker, anchor),
          ]);
        } else if (
          ast.isConditionalTypeNode(n) ||
          ast.isMappedTypeNode(n) ||
          ast.isTypeOperatorNode(n) ||
          ast.isIndexedAccessTypeNode(n) ||
          ast.isTypeQueryNode(n)
        ) {
          rows.push(typeFacts(checker.getTypeFromTypeNode(n), checker, anchor));
        }
        n.forEachChild(visit);
      };
      visit(source);
      return JSON.stringify(rows);
    };
    if (facts(original, base.checker, false) !== facts(marked, proof.checker, true)) {
      return false;
    }
  }
  return true;
}

interface AuthoredSelection {
  readonly origin: string;
  readonly declaration: string;
}
interface InputSite {
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly kind: ast.SyntaxKind;
}

// Coordinates are compared only in byte-identical reopens of the original
// project. Neither a native type ID nor a checker escapes its snapshot.
function coordinate(node: ast.Node) {
  return JSON.stringify([node.getSourceFile().fileName, node.kind, node.getStart(), node.end]);
}

function outerType(node: ast.Node) {
  let n = node;
  while (ast.isParenthesizedTypeNode(n.parent)) {
    n = n.parent;
  }
  return n;
}

/** Read the path of the actual native signature in the generated type, not
 * the source spelling of the call (which may be through an alias). A return
 * type, union or computed symbol isn't a simple property path. Unknown paths
 * require an unsealed check; they are not proof of a deliberately other input. */
function memberPath(d: ast.Node, type: ast.TypeNode, checker: Checker) {
  let member = ast.isFunctionTypeNode(d) ? outerType(d).parent : d;
  const path: string[] = [];
  while (ast.isMethodSignatureDeclaration(member) || ast.isPropertySignatureDeclaration(member)) {
    const symbol = checker.getSymbolAtLocation(member.name);
    if (
      !symbol ||
      ast.isComputedPropertyName(member.name) ||
      !ast.isTypeLiteralNode(member.parent)
    ) {
      return;
    }
    path.push(symbol.name);
    const parent = outerType(member.parent);
    if (parent === type) {
      return path.reverse();
    }
    if (!ast.isPropertySignatureDeclaration(parent.parent) || parent.parent.type !== parent) {
      return;
    }
    member = parent.parent;
  }
}

/** Ask the original caller's checker about just the selected member of just
 * the argument actually copied. Even a recursive type costs at most one
 * lookup per step in this finite path. Never enumerate unrelated siblings. */
function canSelect(site: InputSite, path: readonly string[], wanted: string, original: Native) {
  const source = original.program.getSourceFile(site.file);
  if (!source) {
    return true;
  }
  for (
    let n: ast.Node | undefined = ast.getTokenAtPosition(source, site.start);
    n && n.getStart() === site.start;
    n = n.parent
  ) {
    if (n.kind !== site.kind || n.end !== site.end) {
      continue;
    }
    let type = original.checker.getTypeAtLocation(n);
    for (const name of path) {
      if (type.isUnionType() || type.isIntersectionType()) {
        return true;
      }
      const next = original.checker.getTypeOfPropertyOfType(type, name);
      if (!next || next.isErrorType()) {
        return true;
      }
      type = next;
    }
    // A combined call signature can expose only the first constituent. It
    // cannot prove that the other argument was deliberately selected.
    if (type.isUnionType() || type.isIntersectionType()) {
      return true;
    }
    const signatures = original.checker.getSignaturesOfType(type, SignatureKind.Call);
    return (
      !signatures.length ||
      signatures.some((signature) => {
        const decl = signature.declaration?.resolve();
        return (
          !decl || original.checker.isUnknownSignature(signature) || coordinate(decl) === wanted
        );
      })
    );
  }
  return true;
}

/** Check selected native callables at *surviving* uses. An object result's
 * structural type may replace its authored method by a signature in an
 * erased TypeScript cast. Only an actually selected compiler-certified seal
 * needs a second native view; no source-level points-to graph is needed. */
export class NativeSelections {
  readonly #ledger: CaptureLedger;
  readonly #args = new Map<string, InputSite>();
  readonly #calls = new Map<string, AuthoredSelection>();
  #reopen?: () => Snapshot;
  #sources: readonly string[] | undefined;
  constructor(ledger: CaptureLedger) {
    this.#ledger = ledger;
  }
  #original(node: ast.Node, at = node.getStart()) {
    const origin = this.#ledger.declarationOrigin(node, at);
    return origin && !origin.synthesized
      ? JSON.stringify([origin.file, origin.offset, node.kind])
      : undefined;
  }
  #argument(node: ast.Node) {
    const a = this.#original(node);
    const b = this.#original(node, node.end - 1);
    return a && b ? JSON.stringify([a, b]) : undefined;
  }
  receiver(operand: ast.Expression) {
    for (let value = operand; ; value = value.expression) {
      if (ast.isAsExpression(value) || ast.isSatisfiesExpression(value)) {
        // Forward evidence only from an actual compiler-issued child seal.
        const inherited = this.#ledger.sealedReceiver(value.type);
        if (inherited) {
          return inherited;
        }
      }
      const key = this.#argument(value);
      if (key && this.#args.has(key)) {
        return key;
      }
      if (!ast.isParenthesizedExpression(value)) {
        return;
      }
    }
  }
  rememberProject(
    projectSources: () => readonly ast.SourceFile[],
    markedCalls: () => readonly ast.CallExpression[],
    checker: Checker,
    reopen: () => Snapshot,
  ) {
    if (this.#sources) {
      return;
    }
    const sources = projectSources();
    this.#sources = sources.filter((s) => !s.fileName.endsWith(".d.ts")).map((s) => s.fileName);
    // A module with no marked import can consume another module's result.
    // Freeze the genuinely authored selection before *any* builder runs.
    const visit = (node: ast.Node) => {
      if (isConsumer(node)) {
        const d = checker.getResolvedSignature(node).declaration?.resolve();
        const ref = d && owner(d) && this.#original(d);
        const key = ref && this.#original(node, position(node));
        if (ref && key) {
          this.#calls.set(key, { origin: ref, declaration: coordinate(d) });
        }
      }
      node.forEachChild(visit);
    };
    for (const source of sources) {
      if (!source.fileName.endsWith(".d.ts")) {
        visit(source);
      }
    }
    if (this.#calls.size) {
      this.#reopen = reopen;
      // All original marked applications, including discarded children, are
      // present before the first builder. A later copy inherits this origin.
      for (const call of markedCalls()) {
        for (const arg of call.arguments) {
          const key = this.#argument(arg);
          if (key && this.#ledger.declarationOrigin(arg)?.generation === 0) {
            this.#args.set(key, {
              file: arg.getSourceFile().fileName,
              start: arg.getStart(),
              end: arg.end,
              kind: arg.kind,
            });
          }
        }
      }
    }
  }
  #assertion(d: ast.Node, checker: Checker, wanted: AuthoredSelection, original: () => Native) {
    const key = this.#ledger.sealedReceiver(d);
    if (!key) {
      return;
    }
    for (let n: ast.Node | undefined = d; n; n = n.parent) {
      if (ast.isAsExpression(n) && n.type.getStart() <= d.getStart() && d.end <= n.type.end) {
        const site = this.#args.get(key);
        const path = memberPath(d, n.type, checker);
        return {
          cast: n,
          check: !site || !path || canSelect(site, path, wanted.declaration, original()),
        };
      }
    }
    throw new Error("Missing the native type of a certified result seal");
  }
  verify(
    file: string,
    source: ast.SourceFile,
    checker: Checker,
    program: Program,
    open: (views: ReadonlyMap<string, string>) => Snapshot,
    select: ProjectSelector = firstProject,
  ) {
    const reopen = this.#reopen;
    if (!reopen) {
      return;
    }
    using lifetime = new DisposableStack();
    let authored: Native | undefined;
    const original = () => (authored ??= select(lifetime.use(reopen())));
    const groups = new Map<ast.AsExpression, { call: Consumer; expected: AuthoredSelection }[]>();
    const visit = (node: ast.Node) => {
      if (isConsumer(node)) {
        const key = this.#original(node, position(node));
        const expected = key && this.#calls.get(key);
        if (expected) {
          const d = checker.getResolvedSignature(node).declaration?.resolve();
          const seal = d && this.#assertion(d, checker, expected, original);
          if (seal?.check) {
            const group = groups.get(seal.cast) ?? [];
            group.push({ call: node, expected });
            groups.set(seal.cast, group);
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(source);
    if (!groups.size) {
      return;
    }
    const clean = new Map<string, string>();
    for (const name of this.#sources ?? []) {
      const sf = program.getSourceFile(name);
      const text = sf && unsuppressedText(sf);
      if (text !== undefined) {
        clean.set(name, text);
      }
    }
    using unmasked = clean.size ? open(clean) : undefined;
    const originalErrors = unmasked ? select(unmasked).program.getSemanticDiagnostics() : [];
    for (const [cast, group] of groups) {
      const views = new Map(clean);
      blankSeal(views, cast);
      using baseline = open(views);
      for (const { call, expected } of group) {
        const chain = new Map(views);
        let current = select(baseline);
        let owned: Snapshot | undefined;
        let exact = false;
        try {
          // Follow only declarations the checker actually selected. A chain
          // of genuine nested/cross-file seals takes one additional view per
          // actual hop; each is removed once, with all source offsets intact.
          for (;;) {
            const sf = current.program.getSourceFile(source.fileName);
            const target = sf && containingCall(sf, call, (n) => n);
            const sig = target && current.checker.getResolvedSignature(target);
            const d = sig && !current.checker.isUnknownSignature(sig) && sig.declaration?.resolve();
            if (!d) {
              break;
            }
            if (this.#original(d) === expected.origin) {
              exact = !current.program
                .getSemanticDiagnostics(source.fileName)
                .some((diag) => target && target.getStart() <= diag.pos && diag.pos < target.end);
              break;
            }
            const deeper = this.#assertion(d, current.checker, expected, original);
            if (!deeper) {
              break;
            }
            if (!deeper.check) {
              // The chosen child returned a different capture; the other
              // argument's authored method was never its obligation.
              exact = true;
              break;
            }
            if (!blankSeal(chain, deeper.cast)) {
              break;
            }
            owned?.[Symbol.dispose]();
            owned = undefined;
            owned = open(chain);
            current = select(owned);
          }
        } finally {
          owned?.[Symbol.dispose]();
        }
        if (exact) {
          continue;
        }
        const edits = evolvingLets(call, checker);
        if (edits.length) {
          let text = chain.get(source.fileName) ?? source.text;
          for (const e of [...edits].reverse()) {
            text = text.slice(0, e.at) + e.text + text.slice(e.at);
          }
          const forward = (n: number) =>
            n + edits.filter((e) => e.at <= n).reduce((sum, e) => sum + e.text.length, 0);
          const backward = (n: number) =>
            n - edits.filter((e) => forward(e.at) <= n).reduce((sum, e) => sum + e.text.length, 0);
          const flowViews = new Map(chain).set(source.fileName, text);
          using flow = open(flowViews);
          const proof = select(flow);
          const sf = proof.program.getSourceFile(source.fileName);
          const at = sf && containingCall(sf, call, forward);
          const sig = at && proof.checker.getResolvedSignature(at);
          const d = sig?.declaration?.resolve();
          if (
            sig &&
            d &&
            !proof.checker.isUnknownSignature(sig) &&
            this.#original(d, d.getSourceFile() === sf ? backward(d.getStart()) : d.getStart()) ===
              expected.origin &&
            sameDiagnostics(originalErrors, proof.program.getSemanticDiagnostics(), (f, n) =>
              f === source.fileName ? forward(n) : n,
            ) &&
            at &&
            this.#sources &&
            definiteOwner(proof, at, d, flowViews, open, this.#sources, select)
          ) {
            continue;
          }
        }
        const at = this.#ledger.origin(file, call.getStart());
        throw new Error(
          `${at.file}:${at.line}:${at.column}: Macro expansion changed or cannot certify this selected native method or callable member before result sealing; its original declaration must survive expansion.`,
        );
      }
    }
  }
}
