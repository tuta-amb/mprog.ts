/** A quote construction witness is source data, never a serialized native Type.
 * Only a bound peer in the unchanged author graph may certify type syntax. */
import * as ast from "typescript/ast";
import {
  createNumericLiteral,
  createTupleTypeNode,
  createTypeOperatorNode,
} from "typescript/ast/factory";
import { visitEachChild } from "typescript/ast/visitor";
import {
  API,
  type Checker,
  NodeBuilderFlags,
  SignatureKind,
  SymbolFlags,
  type Type,
  TypeFlags,
} from "typescript/sync";
import { insertionPlan } from "./author-peer-transport.ts";
import type { CaptureOccurrence } from "./capture-types.ts";
import {
  type CapturedFormal,
  capturedFormal,
  concreteSignature,
  directSelection,
  discardedCall,
  sameInputs,
} from "./captured-callable.ts";
import {
  type ConstructionRole,
  portableTypeRecipe,
  retainsConstructionIdentity,
} from "./compiler-result.ts";
import { checkMacroContract } from "./compiler-shim.ts";
import type { AmbientRootBinding } from "./context-ambient-root.ts";
import {
  authorRuntimeQuery,
  type ContextRuntimeValue,
  runtimeValues,
} from "./context-runtime-value.ts";
import { contextTypeHoles } from "./context-type-holes.ts";
import type { HostAuthorPeer, HostProject, HostSource } from "./host-project.ts";
import { verifyResidual } from "./host-residual.ts";
import { receiverOwner } from "./lexical-owner.ts";
import { requireSourceFile } from "./native-project.ts";
import { SourceMap } from "./staging.ts";
import type { TypeOccurrence, TypeRecipe } from "./type-recipe.ts";

type ContextSlot = string | number;
export interface ContextBinding {
  readonly start: number;
  readonly end: number;
  readonly kind: ast.SyntaxKind;
  readonly declarations: readonly string[];
  readonly localOwner?: number;
  readonly ambientRoot?: AmbientRootBinding;
  readonly runtime?: ContextRuntimeValue;
}
export interface ContextRecipe {
  readonly text: string;
  readonly bindings: readonly ContextBinding[];
  readonly slots: readonly { start: number; end: number; name: ContextSlot }[];
  readonly locals?: readonly { start: number; end: number; owner: number }[];
}
export interface ContextObservation {
  readonly formal?: CapturedFormal;
  readonly chunk: number;
  readonly offset: number;
  readonly kind: "call" | "new" | "parameter" | "receiver" | "owner";
  readonly owner?: number;
  readonly residualProperty?: { receiverOwner: number; memberOwner: number };
  readonly classConstruction?: true;
  readonly classReceiver?: { memberIndex: number; parameterIndex?: number; static: boolean };
  readonly type?: ContextRecipe;
  readonly parameters?: readonly ContextRecipe[];
  readonly typeArguments?: readonly ContextRecipe[];
  readonly result?: ContextRecipe;
  readonly declaration?: string;
  readonly recipes?: readonly ContextRecipe[];
  readonly parameterCount?: number;
  readonly typeArgumentCount?: number;
  readonly selected?: number;
}
export interface QuoteContext {
  readonly at: string;
  readonly C?: ContextRecipe;
  readonly I?: ContextRecipe;
  readonly contextTarget?:
    | "quote"
    | "statement"
    | "absent"
    | "unknown"
    | "any"
    | "data"
    | "capture";
  readonly dataFresh?: boolean;
  readonly observations: readonly ContextObservation[];
  readonly slots: readonly string[];
  /** Only these type holes also occur in a native construction witness. */
  readonly typeSlots?: readonly number[];
  readonly unavailable?: string;
  /** An unnameable generated class or its direct instance may only use exact C=P at root. */
  readonly rootOnly?: "class" | "instance";
}
export type QuoteContextMeta = QuoteContext;

function callAt(file: ast.SourceFile, at: number) {
  for (
    let n: ast.Node | undefined = ast.getTokenAtPosition(file, at);
    n && n.getStart() === at;
    n = n.parent
  ) {
    if (ast.isCallExpression(n)) {
      return n;
    }
  }
}
function directCallArgument(call: ast.CallExpression) {
  let operand: ast.Expression = call;
  while (ast.isParenthesizedExpression(operand.parent)) {
    operand = operand.parent;
  }
  const parent = operand.parent;
  return ast.isCallExpression(parent) &&
    parent.arguments.length === 1 &&
    parent.arguments[0] === operand
    ? parent
    : undefined;
}

type AuthorView = Pick<HostAuthorPeer, "checker" | "meta" | "program" | "ambientRoot">;
function quoteTypes(
  project: AuthorView,
  call: ast.CallExpression,
  implementationEnd: number,
  statementSite?: number,
) {
  const c = project.checker;
  const resolved = c.getResolvedSignature(call);
  const helper = resolved.declaration?.resolve();
  const module = c.getSymbolOfSourceFile(project.meta.fileName);
  const canonical = module && c.getExportsOfModule(module).find((sym) => sym.name === "Quote");
  if (
    !helper ||
    !ast.isFunctionDeclaration(helper) ||
    helper.getSourceFile() !== call.getSourceFile() ||
    helper.getStart() < implementationEnd ||
    !canonical ||
    c.isUnknownSignature(resolved)
  ) {
    return;
  }
  function payload(t: Type | undefined): Type | undefined {
    if (!t?.isTypeReference() || t.getTarget().getSymbol()?.id !== canonical?.id) {
      return;
    }
    const args = c.getTypeArguments(t);
    return args.length === 1 && !args[0].isErrorType() ? args[0] : undefined;
  }
  const inferred = c.getTypeArgumentsForResolvedSignature(resolved);
  const output = payload(c.getReturnTypeOfSignature(resolved));
  const target = c.getContextualType(call);
  let C = payload(target);
  let contextTarget: NonNullable<QuoteContext["contextTarget"]> = "absent";
  if (C) {
    contextTarget = "quote";
  } else if (target?.id === c.getUnknownType().id) {
    contextTarget = "unknown";
  } else if (target?.id === c.getAnyType().id) {
    contextTarget = "any";
  } else if (target?.isUnionType() && statementSite !== undefined) {
    // Only a genuine projected statement splice can supply this union.
    // The native statement helper accepts a Quote<unknown> alongside
    // Statements; its other arms do not contextually type the quote body.
    const parent = directCallArgument(call);
    if (!parent || parent.getStart() !== statementSite) {
      return;
    }
    const signature = c.getResolvedSignature(parent);
    const declaration = signature.declaration?.resolve();
    if (
      c.isUnknownSignature(signature) ||
      !declaration ||
      !ast.isFunctionDeclaration(declaration) ||
      declaration.getSourceFile() !== call.getSourceFile() ||
      declaration.getStart() < implementationEnd ||
      signature.getParameters().length !== 1 ||
      c.getParameterType(signature, 0).id !== target.id
    ) {
      return;
    }
    const arms = target.getTypes().flatMap((arm) => {
      const value = payload(arm);
      return value ? [value] : [];
    });
    if (arms.length !== 1 || arms[0].id !== c.getUnknownType().id) {
      return;
    }
    C = arms[0];
    contextTarget = "statement";
  } else if (target) {
    return;
  }
  if (inferred.length !== 1 || !output || output.id !== inferred[0].id) {
    return;
  }
  return { C, I: inferred[0], contextTarget };
}
/** The private projection's constrained primitive overload, not the
 * Quote<T> extraction overload, is the native origin of an actual data hole.
 * Its exact helper range and genuine resolved declaration are both required. */
function dataTypes(project: AuthorView, call: ast.CallExpression, implementationEnd: number) {
  const c = project.checker;
  const sig = c.getResolvedSignature(call);
  const decl = sig.declaration?.resolve();
  if (
    c.isUnknownSignature(sig) ||
    !decl ||
    !ast.isFunctionDeclaration(decl) ||
    decl.getSourceFile() !== call.getSourceFile() ||
    decl.getStart() < implementationEnd ||
    decl.typeParameters?.length !== 1 ||
    decl.parameters.length !== 1 ||
    !decl.parameters[0].type ||
    !decl.type
  ) {
    return;
  }
  const parameter = decl.typeParameters[0];
  const constraint = parameter.constraint;
  if (!constraint || !ast.isUnionTypeNode(constraint)) {
    return;
  }
  const allowed = [
    ast.SyntaxKind.StringKeyword,
    ast.SyntaxKind.NumberKeyword,
    ast.SyntaxKind.BooleanKeyword,
    ast.SyntaxKind.BigIntKeyword,
    ast.SyntaxKind.LiteralType,
    ast.SyntaxKind.UndefinedKeyword,
  ];
  const syntax = constraint.types.map((t) => t.kind);
  if (
    syntax.length !== allowed.length ||
    !allowed.every((k) => syntax.includes(k)) ||
    !constraint.types.some(
      (t) => ast.isLiteralTypeNode(t) && t.literal.kind === ast.SyntaxKind.NullKeyword,
    )
  ) {
    return;
  }
  const binder = c.getTypeAtLocation(parameter.name);
  if (
    !binder.isTypeParameter() ||
    c.getTypeFromTypeNode(decl.parameters[0].type).id !== binder.id ||
    c.getTypeFromTypeNode(decl.type).id !== binder.id
  ) {
    return;
  }
  const args = c.getTypeArgumentsForResolvedSignature(sig);
  const I = c.getReturnTypeOfSignature(sig);
  if (args.length !== 1 || I.id !== args[0].id || I.isErrorType()) {
    return;
  }
  return {
    I,
    C: undefined,
    contextTarget: "data" as const,
    dataFresh: I.isLiteralType() && I.getRegularType()?.id !== I.id,
  };
}
/** No nominal type is serialized. Re-establish the exact class expression or
 * its own native construction in each checker; nested consumers still need I. */
export function nativeRootClass(
  checker: Checker,
  body: ast.Expression,
  inferred: Type,
): QuoteContext["rootOnly"] {
  let expression = body;
  while (ast.isParenthesizedExpression(expression)) {
    expression = expression.expression;
  }
  if (checker.getTypeAtLocation(expression).id !== inferred.id) {
    return;
  }
  if (ast.isClassExpression(expression)) {
    const owner = inferred.getSymbol()?.declarations;
    return owner?.length === 1 && owner[0].resolve() === expression ? "class" : undefined;
  }
  if (!ast.isNewExpression(expression)) {
    return;
  }
  const selected = checker.getResolvedSignature(expression);
  if (
    checker.isUnknownSignature(selected) ||
    checker.getReturnTypeOfSignature(selected).id !== inferred.id
  ) {
    return;
  }
  const cls = nativeClassConstruction(
    checker,
    expression,
    checker.getTypeAtLocation(expression.expression),
    inferred,
  );
  if (!cls) {
    return;
  }
  if (selected.declaration) {
    const ctor = selected.declaration.resolve();
    if (!ctor || !ast.isConstructorDeclaration(ctor) || ctor.parent !== cls) {
      return;
    }
  } else if (
    cls.heritageClauses?.some((clause) => clause.token === ast.SyntaxKind.ExtendsKeyword) ||
    cls.members.some(ast.isConstructorDeclaration)
  ) {
    return;
  }
  return "instance";
}
function quoteOperand(call: ast.CallExpression) {
  const thunk = call.arguments[0];
  return thunk && ast.isArrowFunction(thunk) && !ast.isBlock(thunk.body) ? thunk.body : undefined;
}
function rootClass(project: AuthorView, call: ast.CallExpression, types: { C?: Type; I: Type }) {
  const body = call.arguments[0];
  const c = project.checker;
  if (
    types.C &&
    body &&
    ast.isArrowFunction(body) &&
    !ast.isBlock(body.body) &&
    c.isTypeAssignableTo(types.I, types.C)
  ) {
    return nativeRootClass(c, body.body, types.I);
  }
}
/** Native Identifier.text is decoded even for Unicode escapes. Reserve
 * names at every authored native occurrence, including unresolved references,
 * before inserting private proof declarations. Raw source spelling is not
 * sufficient to guarantee a fresh binding. */
export function nativeIdentifierNames(source: ast.SourceFile): ReadonlySet<string> {
  const result = new Set<string>();
  function visit(n: ast.Node) {
    if (ast.isIdentifier(n)) {
      result.add(n.text);
    }
    n.forEachChild(visit);
  }
  visit(source);
  return result;
}
export function contextPeerInsertion(n: ast.Node) {
  for (let child = n; child.parent; child = child.parent) {
    if (
      (ast.isBlock(child.parent) ||
        ast.isSourceFile(child.parent) ||
        ast.isModuleBlock(child.parent)) &&
      child.parent.statements.some((s) => s === child)
    ) {
      // Keep leading directives attached to their original native token. At
      // file start preserve the shebang and file-level reference pragmas.
      return ast.isSourceFile(child.parent) && child.parent.statements[0] === child
        ? child.getStart()
        : child.pos;
    }
  }
}
function ownerName(n: ast.Node): ast.Identifier | undefined {
  if (
    ast.isClassDeclaration(n) ||
    ast.isFunctionDeclaration(n) ||
    ast.isInterfaceDeclaration(n) ||
    ast.isTypeAliasDeclaration(n) ||
    ast.isMethodDeclaration(n) ||
    ast.isPropertyAssignment(n)
  ) {
    return n.name && ast.isIdentifier(n.name) ? n.name : undefined;
  }
}
export function contextOwnerAt(source: ast.SourceFile, offset: number) {
  const token = ast.getTokenAtPosition(source, offset);
  return ast.isIdentifier(token) && token.getStart() === offset && ownerName(token.parent) === token
    ? token
    : undefined;
}
function declaration(n: ast.Node) {
  return JSON.stringify([n.getSourceFile().fileName, n.kind, n.getStart(), n.end]);
}
function symbolDeclarations(project: Pick<AuthorView, "checker" | "program">, n: ast.Node) {
  const c = project.checker;
  let symbol = ast.isIdentifier(n) ? c.getSymbolAtLocation(n) : undefined;
  if (ast.isThisTypeNode(n)) {
    symbol = c.getTypeFromTypeNode(n).getSymbol();
  }
  // An implicit array/tuple still depends on an actual native library.
  if (ast.isArrayTypeNode(n) || ast.isTupleTypeNode(n)) {
    const t = c.getTypeFromTypeNode(n);
    if (t.isTypeReference()) {
      symbol = t.getTarget().getSymbol();
      // A tuple's native target is anonymous; its inherited native members
      // still expose the actual supplying library declarations.
      if (!symbol && c.isTupleType(t)) {
        return [
          ...new Set(
            c.getPropertiesOfType(t).flatMap((p) => p.declarations.map((h) => h.resolve())),
          ),
        ];
      }
    }
  }
  return symbol
    ? (symbol.flags & SymbolFlags.Alias ? c.getAliasedSymbol(symbol) : symbol).declarations.map(
        (h) => h.resolve(),
      )
    : [];
}
/** A native default-library owner must retain the same actual declaration,
 * not merely be a same-named declaration from a local or ambient supplier. */
function globalDeclaration(program: AuthorView["program"], d: ast.Node) {
  return program.isSourceFileDefaultLibrary(d.getSourceFile()) ? declaration(d) : undefined;
}
function builderSlot(d: ast.Node, site: ast.Node) {
  if (
    !ast.isTypeParameterDeclaration(d) ||
    !ast.isFunctionDeclaration(d.parent) ||
    !ast.isSourceFile(d.parent.parent) ||
    !d.parent.modifiers?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword)
  ) {
    return;
  }
  for (let p: ast.Node | undefined = site; p; p = p.parent) {
    if (p === d.parent) {
      return d.name.text;
    }
  }
}
/** Record the native binding of each external reference in the *bound* peer.
 * A signature-local binder stays in peer syntax; only a genuine enclosing
 * exported builder parameter may become a slot. */
function certifyRecipe(
  project: AuthorView,
  node: ast.TypeNode,
  site: ast.CallExpression,
  localOwner?: (declaration: ast.Node) => number | undefined,
  inaccessible?: (declaration: ast.Node) => void,
  typeHole?: (reference: ast.TypeReferenceNode) => number | undefined,
  runtime?: readonly ContextRuntimeValue[],
): ContextRecipe | undefined {
  const c = project.checker;
  const start = node.getStart();
  const end = node.end;
  const slots: ContextRecipe["slots"][number][] = [];
  const bindings: ContextBinding[] = [];
  const locals: NonNullable<ContextRecipe["locals"]>[number][] = [];
  let invalid = false;
  function visit(n: ast.Node) {
    if (invalid) {
      return;
    }
    if (ast.isTypeReferenceNode(n)) {
      const hole = typeHole?.(n);
      if (hole !== undefined) {
        slots.push({ start: n.getStart() - start, end: n.end - start, name: hole });
        return; // Replace the complete authenticated extractor, not its name.
      }
    }
    if (
      ast.isImportTypeNode(n) ||
      (ast.isTypeQueryNode(n) && !ast.isIdentifier(n.exprName)) ||
      ast.isPrivateIdentifier(n)
    ) {
      invalid = true;
      return;
    }
    if (
      ast.isIdentifier(n) ||
      ast.isArrayTypeNode(n) ||
      ast.isTupleTypeNode(n) ||
      ast.isThisTypeNode(n)
    ) {
      const ds = symbolDeclarations(project, n);
      if (ds.some((d) => !d)) {
        invalid = true;
        return;
      }
      if ((ast.isThisTypeNode(n) || ast.isTypeQueryNode(n.parent)) && !ds.length) {
        invalid = true;
        return;
      }
      const external = ds.filter(
        (d) =>
          d &&
          !(d.getSourceFile() === node.getSourceFile() && d.getStart() >= start && d.end <= end),
      );
      if (external.length) {
        const d = external.length === 1 && external[0];
        const slot = d && builderSlot(d, site);
        if (slot && ast.isIdentifier(n)) {
          slots.push({ start: n.getStart() - start, end: n.end - start, name: slot });
        } else {
          const owner = d && localOwner?.(d);
          const range = { start: n.getStart() - start, end: n.end - start };
          if (owner !== undefined && owner !== false) {
            if (ast.isIdentifier(n)) {
              locals.push({ ...range, owner });
            }
            bindings.push({ ...range, kind: n.kind, declarations: [], localOwner: owner });
          } else {
            const imported =
              runtime &&
              ast.isIdentifier(n) &&
              authorRuntimeQuery(c, quoteOperand(site), node, n, runtime);
            if (imported) {
              bindings.push({ ...range, kind: n.kind, declarations: [], runtime: imported });
              return;
            }
            const anchors = external.map((d) => d && globalDeclaration(project.program, d));
            if (anchors.some((a) => !a)) {
              const ambientRoot = external.length === 1 && project.ambientRoot?.(n);
              if (ambientRoot) {
                bindings.push({ ...range, kind: n.kind, declarations: [], ambientRoot });
                return;
              }
              const hidden = external.find((d, i) => !!d && !anchors[i]);
              if (hidden) {
                inaccessible?.(hidden);
              }
              invalid = true;
              return;
            }
            bindings.push({ ...range, kind: n.kind, declarations: (anchors as string[]).sort() });
          }
        }
      }
    }
    n.forEachChild(visit);
  }
  visit(node);
  return invalid || c.getTypeFromTypeNode(node).isErrorType()
    ? undefined
    : { text: node.getText(), slots, bindings, locals: locals.length ? locals : undefined };
}

/** A direct own data-property read may have a post-check receiver of I in
 * the helper's native inference, while the actual selected residual signature
 * used C. Verify actual native lexical owner, owned member declaration and
 * contextual property correspondence rather than that inconsistent display. */
function ownedReceiverProperty(checker: Checker, node: ast.Node, construction?: Type) {
  if (node.kind !== ast.SyntaxKind.ThisKeyword) {
    return;
  }
  const property = node.parent;
  if (
    !ast.isPropertyAccessExpression(property) ||
    property.expression !== node ||
    property.questionDotToken ||
    !ast.isIdentifier(property.name)
  ) {
    return;
  }
  const owner = receiverOwner(node);
  if (
    !owner ||
    !ast.isMethodDeclaration(owner) ||
    !ownerName(owner) ||
    !ast.isObjectLiteralExpression(owner.parent)
  ) {
    return;
  }
  const object = owner.parent;
  const actual = checker.getTypeAtLocation(object);
  const own = checker.getPropertyOfType(actual, property.name.text);
  const member = own?.declarations.length === 1 && own.declarations[0].resolve();
  if (
    !own ||
    !member ||
    !ast.isPropertyAssignment(member) ||
    member.parent !== object ||
    !ownerName(member)
  ) {
    return;
  }
  const selected = checker.getSymbolAtLocation(property.name);
  if (!selected) {
    return;
  }
  const selectedDecls = selected.declarations.map((h) => h.resolve());
  if (selectedDecls.length !== 1 || selectedDecls[0] !== member) {
    const contextual = construction && checker.getPropertyOfType(construction, property.name.text);
    const declarations = contextual?.declarations.map((h) => h.resolve());
    if (
      !declarations?.length ||
      declarations.length !== selectedDecls.length ||
      !declarations.every(
        (d, i) => d && d === selectedDecls[i] && ast.isPropertySignatureDeclaration(d),
      ) ||
      !checker.isTypeAssignableTo(checker.getTypeOfSymbol(own), checker.getTypeOfSymbol(selected))
    ) {
      return;
    }
  }
  return { owner, member, property };
}
function residualReceiver(
  project: HostProject,
  unit: HostSource,
  map: SourceMap,
  node: ast.Node,
  construction?: Type,
) {
  const data = ownedReceiverProperty(project.checker, node, construction);
  if (!data) {
    return;
  }
  let argument: ast.Expression = data.property;
  while (ast.isParenthesizedExpression(argument.parent)) {
    argument = argument.parent;
  }
  const call = argument.parent;
  if (!ast.isCallExpression(call)) {
    return;
  }
  const index = call.arguments.indexOf(argument);
  if (index < 0) {
    return;
  }
  let callee = call.expression;
  while (ast.isParenthesizedExpression(callee) || ast.isAsExpression(callee)) {
    callee = callee.expression;
  }
  if (!ast.isIdentifier(callee)) {
    return;
  }
  const start = map.fromGenerated(callee.getStart())?.start;
  // The direct receiver exception is only justified when the driver already
  // proved the actual residual target and that formal is explicitly syntax.
  const site = start === undefined ? undefined : verifyResidual(project, unit, callee, start);
  const target = site && project.reachable.find((u) => u.key === site.target.file);
  if (!target || !site) {
    return;
  }
  const contract = checkMacroContract(
    requireSourceFile(project.program, target.path),
    project.checker,
    project.meta,
    project.program,
    project.configured ? target.projection.implementationEnd : undefined,
  );
  if (contract.parameters[site.target.name]?.[index]?.mode !== "syntax") {
    return;
  }
  return data;
}
// Only genuine native parameter and type-argument observations may compare
// two intrinsic forms of never at the root. A quote payload, receiver, or
// selected return value does not acquire that permission.
function observationRole(
  kind: ContextObservation["kind"],
  data: Pick<ContextObservation, "parameterCount" | "typeArgumentCount" | "classConstruction">,
  index: number,
  count: number,
): ConstructionRole {
  if (kind === "parameter") {
    return "inference";
  }
  if (kind !== "call" && kind !== "new") {
    return "payload";
  }
  if (index < (data.parameterCount ?? 0) + (data.typeArgumentCount ?? 0)) {
    return "inference";
  }
  return !data.classConstruction && index === count - 1 ? "callee" : "payload";
}

interface Candidate {
  readonly text: string;
  alternative?: Candidate;
  readonly actual: (
    project: AuthorView,
    call: ast.CallExpression,
    move: (n: number) => number,
  ) => Type | undefined;
  readonly role: ConstructionRole;
  readonly at?: number;
  alias: string;
}
function spellings(candidate?: Candidate): Candidate[] {
  if (!candidate) {
    return [];
  }
  return candidate.alternative ? [candidate, candidate.alternative] : [candidate];
}
/** The native node builder encodes overflowing number literal types as
 * NumericLiteral("Infinity"), which is not a valid source numeric spelling.
 * Normalize only the actual synthetic numeric token, never an identifier or
 * a display string. The complete rebound native type remains the proof. */
function overflowLiteral(node: ast.Node): ast.Node {
  return ast.isNumericLiteral(node) && node.text === "Infinity"
    ? createNumericLiteral("1e309", ast.TokenFlags.None)
    : visitEachChild(node, overflowLiteral);
}
// At a real call, the native printer can expand a hidden reflected literal
// union. For records the same site may preserve a private field alias that
// detached printing expands. Both spellings still need the full peer proof.
function payloadSite(t: Type, call: ast.CallExpression) {
  return t.isUnionType() && t.getTypes().every((member) => member.isLiteralType())
    ? call
    : undefined;
}
const contextPrintFlags = NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias;

// In a lexical scope TS can keep an ambient return alias even when the
// checked signature returns the canonical primitive literal itself. Try the
// whole detached native callable as a second spelling, never as evidence.
function detachedLiteralCallee(checker: Checker, t: Type, node: ast.TypeNode, site: ast.Node) {
  if (!ast.isFunctionTypeNode(node) || !ast.isTypeReferenceNode(node.type)) {
    return;
  }
  const selected = ast.isCallExpression(site) && directSelection(checker, site);
  if (!selected) {
    return;
  }
  const result = checker.getReturnTypeOfSignature(selected);
  if (
    !result.isLiteralType() ||
    (result.flags & ~TypeFlags.Literal) !== 0 ||
    result.getRegularType()?.id !== result.id ||
    result.getSymbol() ||
    result.getAliasSymbol()
  ) {
    return;
  }
  const other = checker.typeToTypeNode(t, undefined, contextPrintFlags);
  return other && ast.isFunctionTypeNode(other) && ast.isLiteralTypeNode(other.type)
    ? other
    : undefined;
}
// Even inside a type argument, the configured peer's SourceFile.imports
// records a literal module specifier as a new occurrence. An impossible
// private annotation must not change that graph for an unrelated quote.
function addsImport(n: ast.Node): true | undefined {
  if (
    ast.isImportTypeNode(n) &&
    ast.isLiteralTypeNode(n.argument) &&
    (ast.isStringLiteral(n.argument.literal) ||
      ast.isNoSubstitutionTemplateLiteral(n.argument.literal))
  ) {
    return true;
  }
  return n.forEachChild(addsImport);
}
function printCandidate(
  api: API,
  checker: Checker,
  t: Type,
  role: ConstructionRole,
  configured: boolean,
  site?: ast.Node,
  flags = 0,
) {
  let node = checker.typeToTypeNode(t, site, contextPrintFlags | flags);
  // Native TS 7.1.2 node builder lacks an empty-tuple spelling for a
  // genuinely inferred tuple target (notably Function.call's [] rest).
  // The native tuple target determines this sole candidate; the bound peer
  // must still certify its exact identity, including native library members.
  if (
    !node &&
    t.isTupleType() &&
    checker.getTypeArguments(t).length === 0 &&
    t.getTarget().elementFlags.length === 0
  ) {
    const empty = createTupleTypeNode([]);
    node = t.getTarget().readonly
      ? createTypeOperatorNode(ast.SyntaxKind.ReadonlyKeyword, empty)
      : empty;
  }
  if (!node) {
    return;
  }
  const print = (n: ast.TypeNode) =>
    portableTypeRecipe(n) && !(configured && addsImport(n))
      ? api.printer.printNode(overflowLiteral(n)).trim()
      : undefined;
  const text = print(node);
  if (!text) {
    return;
  }
  const other = site && role === "callee" && detachedLiteralCallee(checker, t, node, site);
  return { text, fallback: other ? print(other) : undefined };
}
interface Plan {
  readonly quoteStart: number;
  readonly dataStart?: number;
  readonly dataFresh?: boolean;
  readonly statementSite?: number;
  readonly callStart: number;
  readonly at: number;
  readonly location: string;
  readonly C?: Candidate;
  readonly I?: Candidate;
  readonly rootOnly?: QuoteContext["rootOnly"];
  readonly runtime?: readonly ContextRuntimeValue[];
  readonly contextTarget: NonNullable<QuoteContext["contextTarget"]>;
  readonly observations: readonly {
    position?: number;
    meta: ContextObservation;
    candidates: readonly Candidate[];
    residual?: { position: number; method: number; member: number };
  }[];
}
function unavailable(
  at: string,
  reason = "Cannot certify this quote's native construction type here",
): QuoteContext {
  return {
    at,
    slots: [],
    observations: [],
    unavailable: reason,
  };
}

/** Insert private aliases in the actual lexical statement list without editing
 * the helper, then reacquire authentic C/I in the same peer checker. This
 * runs once per author graph, not once per candidate or emitted insertion. */
export function authorQuoteContexts(
  project: HostProject,
  unit: HostSource,
  dataContexts: Map<number, QuoteContext> = new Map(),
): ReadonlyMap<number, QuoteContext> {
  const result = new Map<number, QuoteContext>();
  const file = requireSourceFile(project.program, unit.path);
  // A suppressed error-recovery type is not native witness evidence.
  // Ask the real author checker once with only its actual directive trivia
  // neutralized. Attribute a diagnostic to the raw quoted region, not a
  // separate dormant fragment or ordinary build statement.
  const recovery = project.recoverAuthorDiagnostics(file);
  const plans: Plan[] = [];
  const reservedNames = nativeIdentifierNames(file);
  using api = new API();
  let serial = 0;
  const candidate = (
    t: Type,
    actual: Candidate["actual"],
    role: ConstructionRole = "payload",
    site?: ast.Node,
    flags?: number,
  ): Candidate | undefined => {
    const printed = printCandidate(
      api,
      project.checker,
      t,
      role,
      !!project.configured,
      site,
      flags,
    );
    const at = site && contextPeerInsertion(site);
    if (!printed || (site && at === undefined)) {
      return;
    }
    const spelling = (text: string): Candidate => {
      let alias: string;
      do {
        alias = `$mprog$context${++serial}`;
      } while (file.text.includes(alias) || reservedNames.has(alias));
      return { text, actual, alias, role, at };
    };
    return {
      ...spelling(printed.text),
      alternative: printed.fallback ? spelling(printed.fallback) : undefined,
    };
  };
  for (const quote of unit.projection.quotes) {
    for (const hole of quote.holes) {
      if (hole.category !== "expr") {
        continue;
      }
      const start = unit.projection.holeSites.get(hole.start);
      const call = start === undefined ? undefined : callAt(file, start);
      const types = call && dataTypes(project, call, unit.projection.implementationEnd);
      if (!call || !types) {
        continue;
      }
      const lines = unit.source.slice(0, hole.start).split(/\r\n|[\n\r\u2028\u2029]/u);
      const location = `${unit.key}:${lines.length}:${lines[lines.length - 1].length + 1}`;
      dataContexts.set(hole.start, { ...unavailable(location), contextTarget: "data" });
      const at = contextPeerInsertion(call);
      const I = candidate(
        types.I,
        (p, n) => dataTypes(p, n, 0)?.I,
        undefined,
        payloadSite(types.I, call),
      );
      if (at === undefined || !I) {
        continue;
      }
      plans.push({
        quoteStart: quote.start,
        dataStart: hole.start,
        dataFresh: types.dataFresh,
        callStart: call.getStart(),
        at,
        location,
        I,
        contextTarget: "data",
        observations: [],
      });
    }
  }
  for (const q of unit.projection.quotes) {
    if (q.kind !== "expr") {
      continue;
    }
    const lines = unit.source.slice(0, q.start).split(/\r\n|[\n\r\u2028\u2029]/u);
    const location = `${unit.key}:${lines.length}:${lines[lines.length - 1].length + 1}`;
    result.set(q.start, unavailable(location));
    const error = recovery.find(
      (d) =>
        q.bodyStart <= d.pos &&
        d.pos < q.bodyEnd &&
        !q.holes.some((h) => h.start <= d.pos && d.pos < h.end),
    );
    if (error) {
      const at = unit.source.slice(0, error.pos).split(/\r\n|[\n\r\u2028\u2029]/u);
      result.set(
        q.start,
        unavailable(
          `${unit.key}:${at.length}:${at[at.length - 1].length + 1}`,
          `TS${error.code}: ${error.message}`,
        ),
      );
      continue;
    }
    const start = unit.projection.quoteSites.get(q.start);
    const call = start === undefined ? undefined : callAt(file, start);
    if (!call) {
      continue;
    }
    const at = contextPeerInsertion(call);
    const parent = directCallArgument(call);
    const statementHole =
      parent &&
      unit.projection.quotes
        .flatMap((owner) => owner.holes)
        .find(
          (h) =>
            h.category === "stmt" &&
            h.bodyStart <= q.start &&
            q.end <= h.bodyEnd &&
            unit.projection.holeSites.get(h.start) === parent.getStart(),
        );
    const statementSite = statementHole && unit.projection.holeSites.get(statementHole.start);
    const types = quoteTypes(project, call, unit.projection.implementationEnd, statementSite);
    if (at === undefined || !types) {
      continue;
    }
    const read = (p: AuthorView, n: ast.CallExpression, move: (offset: number) => number) =>
      quoteTypes(
        p,
        n,
        move(unit.projection.implementationEnd),
        statementSite === undefined ? undefined : move(statementSite),
      );
    const I = candidate(
      types.I,
      (p, n, move) => read(p, n, move)?.I,
      undefined,
      payloadSite(types.I, call),
    );
    const runtime = runtimeValues(
      quoteOperand(call),
      project.checker,
      project.configured?.runtimeImport,
      location,
    );
    if (I && runtime.length) {
      const named = candidate(types.I, I.actual, I.role, call, NodeBuilderFlags.UseTypeOfFunction);
      if (named && named.text !== I.text) {
        I.alternative = named;
      }
    }
    const C =
      types.C &&
      candidate(
        types.C,
        (p, n, move) => read(p, n, move)?.C,
        undefined,
        payloadSite(types.C, call),
      );
    const rootOnly = I ? undefined : rootClass(project, call, types);
    if ((!I && !rootOnly) || (types.C && !C)) {
      continue;
    }
    const map = new SourceMap(unit.projection.spans);
    const chunks = q.holes.map((h, i) => ({
      start: i ? q.holes[i - 1].end : q.bodyStart,
      end: h.start,
    }));
    chunks.push({ start: q.holes.at(-1)?.end ?? q.bodyStart, end: q.bodyEnd });
    const observations: Plan["observations"][number][] = [];
    const construction = types.C;
    let failed = false;
    function inspect(n: ast.Node) {
      if (failed) {
        return;
      }
      let kind: ContextObservation["kind"] | undefined;
      if (ast.isNewExpression(n)) {
        kind = "new";
      } else if (ast.isCallExpression(n) || ast.isTaggedTemplateExpression(n)) {
        kind = "call";
      } else if (
        ast.isParameterDeclaration(n) &&
        !n.type &&
        ast.isFunctionLike(n.parent) &&
        "body" in n.parent
      ) {
        kind = "parameter";
      } else if (n.kind === ast.SyntaxKind.ThisKeyword || n.kind === ast.SyntaxKind.SuperKeyword) {
        kind = "receiver";
      }
      if (kind) {
        const position = kind === "call" ? n.end - 1 : n.getStart();
        const authored = map.fromGenerated(position);
        const index = authored
          ? chunks.findIndex((c) => c.start <= authored.start && authored.start < c.end)
          : -1;
        if (authored && index >= 0) {
          const special =
            kind === "receiver" && residualReceiver(project, unit, map, n, construction);
          if (special) {
            const method = ownerName(special.owner);
            const member = ownerName(special.member);
            if (!method || !member) {
              failed = true;
              return;
            }
            observations.push({
              meta: { kind, chunk: index, offset: authored.start - chunks[index].start },
              candidates: [],
              residual: {
                position,
                method: method.getStart(),
                member: member.getStart(),
              },
            });
            return;
          }
          const actual = observeContext(project.checker, project.program, file, position, kind);
          const classOrigin = actual?.classOwner && map.fromGenerated(actual.classOwner.getStart());
          if (!actual || (actual.classOwner && (!classOrigin || classOrigin.stage === 0))) {
            failed = true;
            return;
          }
          const candidates = actual.types.map((t, i) =>
            candidate(
              t,
              (p, call, move) => {
                const data = observeContext(
                  p.checker,
                  p.program,
                  call.getSourceFile(),
                  move(position),
                  kind,
                );
                if (
                  !data ||
                  data.selected !== actual.selected ||
                  data.declaration !== actual.declaration ||
                  data.classConstruction !== actual.classConstruction ||
                  !sameClassReceiver(data.classReceiver, actual.classReceiver) ||
                  data.types.length !== actual.types.length
                ) {
                  return;
                }
                return data.types[i];
              },
              observationRole(kind, actual, i, actual.types.length),
              actual.node,
            ),
          );
          if (candidates.some((c) => !c)) {
            failed = true;
            return;
          }
          observations.push({
            position,
            meta: {
              kind,
              chunk: index,
              offset: authored.start - chunks[index].start,
              formal:
                kind === "call" ? capturedFormal(project, unit, actual.node, (n) => n) : undefined,
              declaration: actual.declaration,
              classConstruction: actual.classConstruction,
              classReceiver: actual.classReceiver,
              selected: actual.selected,
              parameterCount: actual.parameterCount,
              typeArgumentCount: actual.typeArgumentCount,
            },
            candidates: candidates as Candidate[],
          });
        }
      }
      n.forEachChild(inspect);
    }
    call.arguments[0]?.forEachChild(inspect);
    if (failed) {
      continue;
    }
    plans.push({
      quoteStart: q.start,
      callStart: call.getStart(),
      at,
      location,
      I,
      C,
      rootOnly,
      runtime,
      contextTarget: types.contextTarget,
      statementSite,
      observations,
    });
  }
  if (!plans.length) {
    return result;
  }
  const edits = new Map<number, string>();
  const inserted = new Map<Candidate, { at: number; nameOffset: number; typeOffset: number }>();
  for (const p of plans) {
    const witnesses = [p.C, p.I, ...p.observations.flatMap((o) => o.candidates)];
    for (const candidate of witnesses.flatMap(spellings)) {
      const at = candidate.at ?? p.at;
      const prior = edits.get(at) ?? "";
      const head = "\nlet ";
      const nameOffset = prior.length + head.length;
      const typeOffset = nameOffset + candidate.alias.length + 3;
      inserted.set(candidate, { at, nameOffset, typeOffset });
      edits.set(
        at,
        `${prior}${head}${candidate.alias}!: ${candidate.text}; void ${candidate.alias};\n`,
      );
    }
  }
  const ordered = [...edits].sort(([a], [b]) => a - b).map(([at, text]) => ({ at, text }));
  const { text, move, rows: added } = insertionPlan(file.text, ordered);
  return project.withAuthorPeer(file, ordered, (peer) => {
    const f = peer.program.getSourceFile(unit.path);
    if (!f || f.text !== text) {
      return result;
    }
    // Only bind the exact native declaration at a driver's inserted range.
    // Even an equivalent type at a different authored name is no evidence.
    const insertedDeclaration = (w: Candidate) => {
      const range = inserted.get(w);
      if (!range) {
        return;
      }
      const base = move(range.at) - (edits.get(range.at)?.length ?? 0);
      const nameStart = base + range.nameOffset;
      const typeStart = base + range.typeOffset;
      const token = ast.getTokenAtPosition(f, nameStart);
      if (
        !ast.isIdentifier(token) ||
        token.getStart() !== nameStart ||
        token.end !== nameStart + w.alias.length ||
        token.text !== w.alias ||
        !ast.isVariableDeclaration(token.parent) ||
        token.parent.name !== token
      ) {
        return;
      }
      const alias = token.parent;
      if (
        !alias.type ||
        alias.type.getStart() !== typeStart ||
        alias.type.end !== typeStart + w.text.length ||
        alias.type.getText() !== w.text
      ) {
        return;
      }
      return alias;
    };
    const diagnostics = peer.diagnostics();
    // Proof-only annotations may not alter any authentic author diagnostics.
    // Errors inside an unavailable peer alias are local; do not discard other
    // unrelated quotes when one inaccessible inferred type cannot be named.
    if (diagnostics.some((d) => !added.some((a) => a.start <= d.pos && d.end <= a.end))) {
      return result;
    }
    for (const p of plans) {
      const call = callAt(f, move(p.callStart));
      if (!call) {
        continue;
      }
      const inaccessible = (d: ast.Node) => {
        const name = ownerName(d)?.text;
        const reason = name
          ? `Cannot express this quote's native construction type: declaration '${name}' is not nameable in the generated application`
          : "Cannot express this quote's native construction type: a genuine native declaration owner is not nameable in the generated application";
        if (p.dataStart !== undefined) {
          dataContexts.set(p.dataStart, {
            ...unavailable(p.location, reason),
            contextTarget: "data",
          });
        } else {
          result.set(p.quoteStart, unavailable(p.location, reason));
        }
      };
      const quote = unit.projection.quotes.find((q) => q.start === p.quoteStart);
      const typeHole =
        p.dataStart === undefined && quote
          ? contextTypeHoles(peer.checker, f, unit.projection, quote, move)
          : undefined;
      const verify = (primary: Candidate, localOwner?: (d: ast.Node) => number | undefined) => {
        let hidden: ast.Node | undefined;
        for (const w of spellings(primary)) {
          const alias = insertedDeclaration(w);
          if (
            !alias?.type ||
            diagnostics.some((d) => alias.getStart() <= d.pos && d.end <= alias.end)
          ) {
            continue;
          }
          const actual = w.actual(peer, call, move);
          const rebound = peer.checker.getTypeFromTypeNode(alias.type);
          if (
            !actual ||
            !retainsConstructionIdentity(peer.checker, actual, rebound, call, w.role)
          ) {
            continue;
          }
          const recipe = certifyRecipe(
            peer,
            alias.type,
            call,
            localOwner,
            (d) => {
              hidden ??= d;
            },
            typeHole,
            w === p.I?.alternative ? p.runtime : undefined,
          );
          if (recipe) {
            return recipe;
          }
        }
        if (hidden) {
          inaccessible(hidden);
        }
      };
      const C = p.C && verify(p.C);
      const I = p.I && verify(p.I);
      if (p.dataStart !== undefined) {
        const actual = dataTypes(peer, call, 0);
        if (actual && I && actual.dataFresh === p.dataFresh) {
          dataContexts.set(p.dataStart, {
            at: p.location,
            I,
            contextTarget: "data",
            dataFresh: p.dataFresh,
            slots: [
              ...new Set(I.slots.map((slot) => slot.name).filter((s) => typeof s === "string")),
            ],
            observations: [],
          });
        }
        continue;
      }
      const actual = quoteTypes(
        peer,
        call,
        move(unit.projection.implementationEnd),
        p.statementSite === undefined ? undefined : move(p.statementSite),
      );
      if (actual?.contextTarget !== p.contextTarget) {
        continue;
      }
      const rootOnly =
        p.rootOnly && actual && rootClass(peer, call, actual) === p.rootOnly
          ? p.rootOnly
          : undefined;
      if ((!I && !rootOnly) || (p.C && !C)) {
        continue;
      }
      const observations: ContextObservation[] = [];
      const owners = new Map<string, number>();
      if (!quote) {
        continue;
      }
      const chunks = quote.holes.map((h, i) => ({
        start: i ? quote.holes[i - 1].end : quote.bodyStart,
        end: h.start,
      }));
      chunks.push({ start: quote.holes.at(-1)?.end ?? quote.bodyStart, end: quote.bodyEnd });
      const map = new SourceMap(unit.projection.spans);
      const localOwner = (d: ast.Node) => {
        const name = ownerName(d);
        if (!name || d.getSourceFile() !== f) {
          return;
        }
        const pos = name.getStart();
        if (added.some((a) => a.start <= pos && pos < a.end)) {
          return;
        }
        const original =
          pos - added.filter((a) => a.end <= pos).reduce((sum, a) => sum + a.end - a.start, 0);
        const authored = map.fromGenerated(original);
        const chunk = authored
          ? chunks.findIndex((c) => c.start <= authored.start && authored.start < c.end)
          : -1;
        if (!authored || chunk < 0) {
          return;
        }
        const offset = authored.start - chunks[chunk].start;
        const key = `${chunk}:${offset}`;
        let owner = owners.get(key);
        if (owner === undefined) {
          owner = owners.size;
          owners.set(key, owner);
          observations.push({ kind: "owner", chunk, offset, owner, recipes: [] });
        }
        return owner;
      };
      let failed = false;
      for (const o of p.observations) {
        if (o.residual) {
          const node = contextObservationNode(f, move(o.residual.position), "receiver");
          const data = node && ownedReceiverProperty(peer.checker, node, actual?.C);
          if (
            !data ||
            ownerName(data.owner)?.getStart() !== move(o.residual.method) ||
            ownerName(data.member)?.getStart() !== move(o.residual.member)
          ) {
            failed = true;
            break;
          }
          const receiverOwner = localOwner(data.owner);
          const memberOwner = localOwner(data.member);
          if (receiverOwner === undefined || memberOwner === undefined) {
            failed = true;
            break;
          }
          observations.push({
            ...o.meta,
            recipes: [],
            residualProperty: { receiverOwner, memberOwner },
          });
          continue;
        }
        if (o.position !== undefined) {
          const observed = observeContext(
            peer.checker,
            peer.program,
            f,
            move(o.position),
            o.meta.kind,
          );
          const formal = o.meta.formal;
          const rebound = formal && observed && capturedFormal(peer, unit, observed.node, move);
          if (
            !observed ||
            (formal &&
              (!rebound ||
                formal.file !== rebound.file ||
                formal.name !== rebound.name ||
                formal.index !== rebound.index ||
                formal.discarded !== rebound.discarded)) ||
            observed.declaration !== o.meta.declaration ||
            observed.selected !== o.meta.selected ||
            observed.classConstruction !== o.meta.classConstruction ||
            !sameClassReceiver(observed.classReceiver, o.meta.classReceiver) ||
            observed.parameterCount !== o.meta.parameterCount ||
            observed.typeArgumentCount !== o.meta.typeArgumentCount ||
            observed.types.length !== o.candidates.length
          ) {
            failed = true;
            break;
          }
        }
        const recipes = o.candidates.map((w) => verify(w, localOwner));
        if (recipes.some((r) => !r)) {
          failed = true;
          break;
        }
        observations.push({ ...o.meta, recipes: recipes as ContextRecipe[] });
      }
      if (failed) {
        continue;
      }
      const witnesses = [
        ...(C?.slots ?? []),
        ...(I?.slots ?? []),
        ...observations.flatMap((o) => o.recipes?.flatMap((r) => r.slots) ?? []),
      ];
      const names = [...new Set(witnesses.map((s) => s.name))];
      const typeSlots = names.filter((s) => typeof s === "number");
      result.set(p.quoteStart, {
        at: p.location,
        C,
        I,
        rootOnly,
        contextTarget: p.contextTarget,
        slots: names.filter((s) => typeof s === "string"),
        ...(typeSlots.length ? { typeSlots } : {}),
        observations,
      });
    }
    return result;
  });
}

export interface RenderedContextRecipe {
  readonly text: string;
  readonly bindings: readonly ContextBinding[];
  readonly types: readonly TypeOccurrence[];
  readonly occurrences: readonly CaptureOccurrence[];
}
export function renderContextRecipe(
  recipe: ContextRecipe,
  slots: readonly { name: ContextSlot; recipe: TypeRecipe }[],
  owners: ReadonlyMap<number, string> = new Map(),
  runtimeName?: (value: ContextRuntimeValue) => string | undefined,
): RenderedContextRecipe {
  let text = "";
  let pos = 0;
  const types: TypeOccurrence[] = [];
  const occurrences: CaptureOccurrence[] = [];
  const moves: { end: number; delta: number }[] = [];
  for (const hole of [
    ...recipe.slots,
    ...(recipe.locals ?? []),
    ...recipe.bindings.flatMap((b) =>
      b.runtime ? [{ start: b.start, end: b.end, runtime: b.runtime }] : [],
    ),
  ].sort((a, b) => a.start - b.start)) {
    if ("owner" in hole || "runtime" in hole) {
      const name = "runtime" in hole ? runtimeName?.(hole.runtime) : owners.get(hole.owner);
      if (!name || hole.start < pos || hole.end <= hole.start || hole.end > recipe.text.length) {
        throw new Error("Missing native generated observation or runtime query owner");
      }
      text += recipe.text.slice(pos, hole.start) + name;
      moves.push({ end: hole.end, delta: name.length - (hole.end - hole.start) });
      pos = hole.end;
      continue;
    }
    const slot = slots.find((s) => s.name === hole.name)?.recipe;
    if (!slot || hole.start < pos || hole.end <= hole.start || hole.end > recipe.text.length) {
      throw new Error("Invalid native context slot");
    }
    text += `${recipe.text.slice(pos, hole.start)}(`;
    const start = text.length;
    text += slot.text;
    types.push({
      start,
      end: text.length,
      at: "quote construction context",
      origin: slot.origin,
      authored: !!slot.copy,
    });
    if (slot.copy) {
      const begin = start + slot.copy.offset;
      occurrences.push({
        start: begin,
        end: begin + slot.copy.capture.text.length,
        capture: slot.copy.capture,
        typeHole: "quote construction context",
      });
    }
    text += ")";
    moves.push({ end: hole.end, delta: slot.text.length + 2 - (hole.end - hole.start) });
    pos = hole.end;
  }
  text += recipe.text.slice(pos);
  const move = (n: number) =>
    n + moves.filter((m) => m.end <= n).reduce((sum, m) => sum + m.delta, 0);
  return {
    text,
    bindings: recipe.bindings.map((b) => ({ ...b, start: move(b.start), end: move(b.end) })),
    types,
    occurrences,
  };
}
/** Peer syntax can leave the author checker only with exact lexical bindings.
 * Native intrinsic and local type-literal binders require no external owner. */
export function verifyContextBindings(
  checker: Checker,
  program: AuthorView["program"],
  node: ast.TypeNode,
  bindings: readonly ContextBinding[],
  owners: ReadonlyMap<number, ast.Identifier> = new Map(),
  evidence: {
    readonly ambientRoot?: (node: ast.Node, value: AmbientRootBinding) => boolean;
    readonly runtime?: (node: ast.Node, value: ContextRuntimeValue) => boolean;
  } = {},
): boolean {
  if (checker.getTypeFromTypeNode(node).isErrorType()) {
    return false;
  }
  const base = node.getStart();
  return bindings.every((b) => {
    for (
      let n: ast.Node | undefined = ast.getTokenAtPosition(node.getSourceFile(), base + b.start);
      n && n.getStart() === base + b.start;
      n = n.parent
    ) {
      if (n.kind !== b.kind || n.end !== base + b.end) {
        continue;
      }
      if (b.ambientRoot) {
        return evidence.ambientRoot?.(n, b.ambientRoot) === true;
      }
      if (b.runtime) {
        return evidence.runtime?.(n, b.runtime) === true;
      }
      const declarations = symbolDeclarations({ checker, program }, n);
      if (b.localOwner !== undefined) {
        const owner = owners.get(b.localOwner);
        return (
          !!owner &&
          declarations.length === 1 &&
          declarations[0] === owner.parent &&
          ownerName(owner.parent) === owner
        );
      }
      const ds = declarations.map((d) => d && globalDeclaration(program, d)).sort();
      return ds.length === b.declarations.length && ds.every((d, i) => d === b.declarations[i]);
    }
    return false;
  });
}

type ClassReceiver = ContextObservation["classReceiver"];
function sameClassReceiver(a: ClassReceiver, b: ClassReceiver) {
  return (
    a?.memberIndex === b?.memberIndex &&
    a?.parameterIndex === b?.parameterIndex &&
    a?.static === b?.static
  );
}
/** For a generated class the native lexical/class declaration, not a
 * rebuilt object shape, is the identity of polymorphic this. Observe only
 * a direct own data-member access here; arbitrary this remains strict. */
function nativeClassReceiver(checker: Checker, node: ast.Node) {
  if (node.kind !== ast.SyntaxKind.ThisKeyword) {
    return;
  }
  const access = node.parent;
  if (
    !ast.isPropertyAccessExpression(access) ||
    access.expression !== node ||
    access.questionDotToken ||
    !ast.isIdentifier(access.name)
  ) {
    return;
  }
  const owner = receiverOwner(node);
  const cls = owner && (ast.isClassLikeDeclaration(owner) ? owner : owner.parent);
  if (!cls || !ast.isClassLikeDeclaration(cls)) {
    return;
  }
  const sym = checker.getSymbolOfDeclaration(cls);
  const receiver = checker.getTypeAtLocation(node);
  if (!sym || receiver.getSymbol()?.id !== sym.id) {
    return;
  }
  const instance = checker.getDeclaredTypeOfSymbol(sym);
  const classValue = checker.getTypeOfSymbol(sym);
  if (
    receiver.id !== instance.id &&
    receiver.id !== classValue.id &&
    (!receiver.isTypeParameter() || receiver.getConstraint()?.id !== instance.id)
  ) {
    return;
  }
  const member = checker.getSymbolAtLocation(access.name);
  const d = member?.declarations.length === 1 && member.declarations[0].resolve();
  if (!member || !d) {
    return;
  }
  let element: ast.ClassElement;
  let parameterIndex: number | undefined;
  if (ast.isPropertyDeclaration(d) && d.parent === cls && ast.isIdentifier(d.name)) {
    element = d;
  } else if (
    ast.isParameterDeclaration(d) &&
    ast.isConstructorDeclaration(d.parent) &&
    d.parent.parent === cls &&
    ast.isParameterPropertyDeclaration(d, d.parent) &&
    ast.isIdentifier(d.name) &&
    checker.getSymbolsOfParameterPropertyDeclaration(d).property.id === member.id
  ) {
    element = d.parent;
    parameterIndex = d.parent.parameters.indexOf(d);
    if (parameterIndex < 0 || receiver.id === classValue.id) {
      return;
    }
  } else {
    return;
  }
  const memberIndex = cls.members.indexOf(element);
  if (memberIndex < 0) {
    return;
  }
  return {
    owner: cls,
    member: { memberIndex, parameterIndex, static: receiver.id === classValue.id },
    type: checker.getTypeAtLocation(access),
  };
}
/** A direct new(class {...}) construction does not need invented type syntax.
 * Both construct and instance Types must be the actual same-checker Types of
 * the very class expression that the syntax is constructing. */
function nativeClassConstruction(
  checker: Checker,
  node: ast.NewExpression,
  callee: Type,
  result: Type,
) {
  let value = node.expression;
  while (ast.isParenthesizedExpression(value)) {
    value = value.expression;
  }
  if (!ast.isClassExpression(value) || value.typeParameters?.length) {
    return;
  }
  const sym = checker.getSymbolOfDeclaration(value);
  if (
    sym?.declarations.length !== 1 ||
    sym.declarations[0].resolve() !== value ||
    checker.getTypeOfSymbol(sym).id !== callee.id ||
    checker.getDeclaredTypeOfSymbol(sym).id !== result.id
  ) {
    return;
  }
  return value;
}
interface Observation {
  readonly node: ast.Node;
  readonly classOwner?: ast.ClassLikeDeclaration;
  readonly classConstruction?: true;
  readonly classReceiver?: ContextObservation["classReceiver"];
  readonly types: readonly Type[];
  readonly declaration?: string;
  readonly selected?: number;
  readonly parameterCount?: number;
  readonly typeArgumentCount?: number;
}
/** Observe native selected signatures, including parameters and instantiated
 * type arguments even when all overloads return the same type. Selection of
 * a captured callable uses a native candidate index only in conjunction with
 * the independently verified *entire* callable type and its ordered ABI. */
export function contextObservationNode(
  source: ast.SourceFile,
  offset: number,
  kind: ContextObservation["kind"],
): ast.Node | undefined {
  if (kind === "owner") {
    return contextOwnerAt(source, offset);
  }
  for (let n: ast.Node | undefined = ast.getTokenAtPosition(source, offset); n; n = n.parent) {
    if (kind === "parameter" && ast.isParameterDeclaration(n) && n.getStart() === offset) {
      return n;
    }
    if (
      kind === "receiver" &&
      n.getStart() === offset &&
      (n.kind === ast.SyntaxKind.ThisKeyword || n.kind === ast.SyntaxKind.SuperKeyword)
    ) {
      return n;
    }
    if (
      (kind === "new" && n.getStart() === offset && ast.isNewExpression(n)) ||
      (kind === "call" &&
        n.end === offset + 1 &&
        (ast.isCallExpression(n) || ast.isTaggedTemplateExpression(n)))
    ) {
      return n;
    }
    if (n.getStart() < offset && n.end > offset + 1) {
      break;
    }
  }
}
export function observeContext(
  checker: Checker,
  program: AuthorView["program"],
  source: ast.SourceFile,
  offset: number,
  kind: ContextObservation["kind"],
): Observation | undefined {
  if (kind === "owner") {
    const node = contextOwnerAt(source, offset);
    return node ? { node, types: [] } : undefined;
  }
  for (let n: ast.Node | undefined = ast.getTokenAtPosition(source, offset); n; n = n.parent) {
    if (kind === "parameter" && ast.isParameterDeclaration(n) && n.getStart() === offset) {
      return { node: n, types: [checker.getTypeAtLocation(n.name)] };
    }
    if (
      kind === "receiver" &&
      n.getStart() === offset &&
      (n.kind === ast.SyntaxKind.ThisKeyword || n.kind === ast.SyntaxKind.SuperKeyword)
    ) {
      const cls = nativeClassReceiver(checker, n);
      return cls
        ? {
            node: n,
            classOwner: cls.owner,
            classReceiver: cls.member,
            types: [cls.type],
          }
        : { node: n, types: [checker.getTypeAtLocation(n)] };
    }
    if (
      (kind === "new" && n.getStart() === offset && ast.isNewExpression(n)) ||
      (kind === "call" &&
        n.end === offset + 1 &&
        (ast.isCallExpression(n) || ast.isTaggedTemplateExpression(n)))
    ) {
      const sig = checker.getResolvedSignature(n);
      const decl = sig.declaration?.resolve();
      if (checker.isUnknownSignature(sig)) {
        return;
      }
      const value = checker.getTypeAtLocation(
        ast.isTaggedTemplateExpression(n) ? n.tag : n.expression,
      );
      const callee = ast.isCallChain(n) ? checker.getNonNullableType(value) : value;
      const signatures = checker.getSignaturesOfType(
        callee,
        ast.isNewExpression(n) ? SignatureKind.Construct : SignatureKind.Call,
      );
      const selectedResult = checker.getReturnTypeOfSignature(sig);
      const directClass =
        ast.isNewExpression(n) && nativeClassConstruction(checker, n, callee, selectedResult);
      const selections = signatures.flatMap((s, i) =>
        (decl ? s.declaration?.resolve() === decl : s.id === sig.id) ? [i] : [],
      );
      // A synthesized default constructor has no declaration handle. Prove
      // the native singleton by same-checker signature ID and its actual
      // named/anonymous class value owner, never by a guessed declaration.
      if (!decl) {
        const handles = callee.getSymbol()?.declarations;
        const owner = handles?.length === 1 && handles[0].resolve();
        if (
          !ast.isNewExpression(n) ||
          !owner ||
          (!ast.isClassDeclaration(owner) && owner !== directClass) ||
          !(ast.isClassDeclaration(owner) || ast.isClassExpression(owner)) ||
          owner.members.some(ast.isConstructorDeclaration)
        ) {
          return;
        }
      }
      // Union signatures and generated synthetic signatures may not select a
      // unique declaration. Do not assert identity by matching display text.
      if (selections.length !== 1) {
        return;
      }
      const typeArguments = checker.getTypeArgumentsForResolvedSignature(sig);
      const parameters = sig.getParameters().map((_, i) => checker.getParameterType(sig, i));
      return {
        node: n,
        classOwner: directClass || undefined,
        classConstruction: directClass ? true : undefined,
        types: directClass
          ? [...parameters, ...typeArguments]
          : [...parameters, ...typeArguments, selectedResult, callee],
        selected: selections[0],
        declaration: decl && globalDeclaration(program, decl),
        parameterCount: parameters.length,
        typeArgumentCount: typeArguments.length,
      };
    }
    if (n.getStart() < offset && n.end > offset + 1) {
      break;
    }
  }
}
export function verifyContextObservation(
  checker: Checker,
  program: AuthorView["program"],
  source: ast.SourceFile,
  offset: number,
  observation: ContextObservation,
  peers: readonly ast.TypeNode[],
  owners: ReadonlyMap<number, ast.Identifier> = new Map(),
  construction?: ast.TypeNode,
  authority?: {
    readonly retained: boolean;
    verify(call: ast.CallExpression, formal: CapturedFormal, expected: Type): boolean;
  },
): boolean {
  if (observation.residualProperty) {
    const node = contextObservationNode(source, offset, "receiver");
    const data =
      node &&
      ownedReceiverProperty(
        checker,
        node,
        construction && checker.getTypeFromTypeNode(construction),
      );
    const { receiverOwner, memberOwner } = observation.residualProperty;
    return (
      !!data &&
      peers.length === 0 &&
      owners.get(receiverOwner)?.parent === data.owner &&
      owners.get(memberOwner)?.parent === data.member
    );
  }
  const data = observeContext(checker, program, source, offset, observation.kind);
  if (
    !data ||
    data.declaration !== observation.declaration ||
    data.selected !== observation.selected ||
    data.parameterCount !== observation.parameterCount ||
    data.typeArgumentCount !== observation.typeArgumentCount ||
    data.classConstruction !== observation.classConstruction ||
    !sameClassReceiver(data.classReceiver, observation.classReceiver) ||
    data.types.length !== peers.length
  ) {
    return false;
  }
  const same = (t: Type, i: number) => {
    const expected = checker.getTypeFromTypeNode(peers[i]);
    // The actual function declaration can be a captured caller overload;
    // verify its native callable ABI including ordered generic binders.
    const role = observationRole(observation.kind, data, i, peers.length);
    return retainsConstructionIdentity(checker, t, expected, data.node, role);
  };
  const formal = observation.formal;
  if (!formal || !ast.isCallExpression(data.node) || !authority) {
    return data.types.every(same);
  }
  // Preserve every ordered argument and instantiated type argument. Only
  // the final two observations (return, callee) admit the direct proof.
  const last = peers.length - 1;
  if (!data.types.slice(0, last - 1).every(same)) {
    return false;
  }
  if (!authority.retained && same(data.types[last - 1], last - 1) && same(data.types[last], last)) {
    return true;
  }
  const expected = checker.getTypeFromTypeNode(peers[last]);
  const wanted = concreteSignature(checker, expected);
  const selected = directSelection(checker, data.node);
  if (
    !wanted ||
    !selected ||
    !sameInputs(checker, selected, wanted, data.node) ||
    !checker.isTypeAssignableTo(data.types[last], expected)
  ) {
    return false;
  }
  const result = checker.getReturnTypeOfSignature(wanted);
  const actual = checker.getReturnTypeOfSignature(selected);
  return (
    retainsConstructionIdentity(
      checker,
      result,
      checker.getTypeFromTypeNode(peers[last - 1]),
      data.node,
    ) &&
    (checker.isTypeAssignableTo(actual, result) ||
      (result.id === checker.getVoidType().id &&
        formal.discarded &&
        discardedCall(checker, data.node))) &&
    authority.verify(data.node, formal, expected)
  );
}
