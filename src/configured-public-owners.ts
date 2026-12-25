/** Follow references in the prospective public declarations, including native
 * bindings with no resolved filename. Never seed this walk from all @types
 * files or every export of a named import's package. */
import * as ts from "typescript/ast";
import {
  type Symbol as NativeSymbol,
  ObjectFlags,
  type Project,
  SymbolFlags,
  type Type,
} from "typescript/sync";
import { closedConditionalResults } from "./configured-closed-conditional.ts";
import { conditionalOwners, scalarEnvelope } from "./configured-conditional-owners.ts";
import { keyMembership } from "./configured-keyof-membership.ts";
import { observeScalar, ordinaryScalarOwner, scalarOperands } from "./configured-scalar-owners.ts";
import { requireSourceFile } from "./native-project.ts";

/** Only inspect instantiated value surfaces. A reference keeps real inferable
 * slots; a structural alias can erase a parameter or use it only as a key. */
function boxedSuppliers(p: Project, demands: readonly ts.Node[], sourceSites: number) {
  const work = [...p.checker.getTypeAtLocation(demands)];
  const seen = new Set<Type>();
  const owners = new Set<NativeSymbol | undefined>();
  const demand = (owner: NativeSymbol | undefined) => owners.add(owner);
  let all = false;
  function envelope() {
    if (!all) {
      all = true;
      for (const t of scalarEnvelope(p)) {
        demand(ordinaryScalarOwner(p.checker, t));
      }
    }
  }
  const boxed = (t: Type) =>
    observeScalar(p.checker, t, demand, (_, owner) => demand(owner), envelope);
  // A recursive alias can produce a fresh native instantiation at every
  // step. Bound speculative projection, not the number of explicit demands.
  const budget = 512 + 8 * (sourceSites + demands.length);
  let projected = 0;
  for (let t = work.pop(); t; t = work.pop()) {
    if (seen.has(t)) {
      continue;
    }
    seen.add(t);
    const values = scalarOperands(t);
    if (values) {
      values.forEach(boxed);
    } else if (t.isUnionType() || t.isIntersectionType()) {
      const base = t.isUnionType() ? p.checker.getBaseTypeOfLiteralType(t) : t;
      if (base !== t) {
        work.push(base);
      } else {
        work.push(...t.getTypes());
      }
    } else if (t.isTypeReference()) {
      work.push(...p.checker.getTypeArguments(t));
      projected++;
    } else if (t.isTypeParameter()) {
      for (const bound of [t.getConstraint(), t.getDefault()]) {
        if (bound) {
          work.push(bound);
        }
      }
    } else if (
      t.isMappedType() ||
      (t.isObjectType() &&
        t.objectFlags & ObjectFlags.Instantiated &&
        t.objectFlags & ObjectFlags.Anonymous)
    ) {
      // In particular, inspect the values, not the keys of a mapped type.
      work.push(...p.checker.getTypeOfSymbol(p.checker.getPropertiesOfType(t)));
      for (const index of t.getIndexInfos()) {
        work.push(index.valueType);
      }
      for (const sig of [...t.getCallSignatures(), ...t.getConstructSignatures()]) {
        for (const [i] of sig.getParameters().entries()) {
          work.push(p.checker.getParameterType(sig, i));
        }
        const self = sig.getThisParameter();
        if (self) {
          work.push(p.checker.getTypeOfSymbol(self));
        }
        const pred = p.checker.getTypePredicateOfSignature(sig)?.type;
        if (pred) {
          work.push(pred);
        }
        work.push(sig.getReturnType());
      }
      projected++;
    }
    if (projected > budget) {
      // Prove the remaining scalar envelope against these two actual
      // environments, never by sweeping their global members or lib ASTs.
      envelope();
      break;
    }
  }
  return owners;
}

function intrinsicGlobal(p: Project, symbol: NativeSymbol): boolean {
  return (
    symbol.name === "globalThis" &&
    !symbol.declarations.length &&
    symbol === p.checker.resolveName("globalThis", SymbolFlags.Value)
  );
}
// Only emitted module-private, non-generic aliases may be opened at their use
// sites. In particular an alias exposed by an export list is a public root.
function privateAliases(
  p: Project,
  file: ts.SourceFile,
  definitions: Map<NativeSymbol, ts.TypeAliasDeclaration>,
) {
  const aliases = file.statements
    .filter(ts.isTypeAliasDeclaration)
    .filter((d) => !d.typeParameters?.length);
  const module = aliases.length && p.checker.getSymbolAtLocation(file);
  if (!module) {
    return;
  }
  const exported = new Set(
    p.checker
      .getExportsOfModule(module)
      .map((s) => (s.flags & SymbolFlags.Alias ? p.checker.getAliasedSymbol(s) : s)),
  );
  const hidden = new Set<ts.Node>();
  const symbols = p.checker.getSymbolAtLocation(aliases.map((d) => d.name));
  for (const [i, symbol] of symbols.entries()) {
    if (symbol && !exported.has(symbol)) {
      definitions.set(symbol, aliases[i]);
      hidden.add(aliases[i]);
    }
  }
  return hidden;
}
// A closed scalar spelling cannot inspect a boxed primitive's ambient members.
function closedScalar(n: ts.TypeNode): boolean {
  return (
    ts.isKeywordTypeNode(n) ||
    ts.isLiteralTypeNode(n) ||
    (ts.isParenthesizedTypeNode(n) && closedScalar(n.type)) ||
    (ts.isUnionTypeNode(n) && n.types.every(closedScalar))
  );
}

function references(
  p: Project,
  declaration: ts.Node,
  globalKeys: (s: NativeSymbol) => void,
  conditional: (test: ts.ConditionalTypeNode) => void,
  keys: ReturnType<typeof keyMembership>,
  closedResult: ReturnType<typeof closedConditionalResults>,
  definitions: Map<NativeSymbol, ts.TypeAliasDeclaration>,
) {
  const hidden = ts.isSourceFile(declaration)
    ? privateAliases(p, declaration, definitions)
    : undefined;
  const names: ts.Node[] = [];
  const implicit: ts.Node[] = [];
  const exposed: ts.Node[] = [];
  const reduced = new Set<ts.ConditionalTypeNode>();
  let inProvenOperand = false;
  let keySites = 0;
  const symbols: (NativeSymbol | undefined)[] = [];
  function operand(node: ts.TypeNode, unwrapReadonly = false) {
    // Normalize transparent, native-bound spelling only at an existing
    // projection. A generic application or external alias is not syntax sugar.
    let n = node;
    const seen = new Set<ts.TypeNode>();
    while (!seen.has(n)) {
      seen.add(n);
      if (
        ts.isParenthesizedTypeNode(n) ||
        (unwrapReadonly && ts.isTypeOperatorNode(n) && n.operator === ts.SyntaxKind.ReadonlyKeyword)
      ) {
        n = n.type;
        continue;
      }
      if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && !n.typeArguments?.length) {
        const symbol = p.checker.getSymbolAtLocation(n.typeName);
        const alias = symbol && definitions.get(symbol);
        if (alias && alias.getSourceFile() === n.getSourceFile()) {
          n = alias.type;
          continue;
        }
      }
      break;
    }
    return n;
  }
  function passiveMappedKey(use: ts.TypeReferenceNode) {
    let arg: ts.TypeNode = use;
    while (ts.isParenthesizedTypeNode(arg.parent)) {
      arg = arg.parent;
    }
    const parent = arg.parent;
    let scope: ts.TypeReferenceNode | ts.ImportTypeNode | ts.MappedTypeNode;
    if (
      (ts.isTypeReferenceNode(parent) || ts.isImportTypeNode(parent)) &&
      parent.typeArguments?.includes(arg)
    ) {
      scope = parent;
    } else if (
      ts.isTypeParameterDeclaration(parent) &&
      parent.constraint === arg &&
      ts.isMappedTypeNode(parent.parent)
    ) {
      scope = parent.parent;
    } else {
      return false;
    }
    const body = operand(use);
    if (body === use || !closedScalar(body)) {
      return false;
    }
    const [map, key] = p.checker.getTypeAtLocation([scope, use]);
    if (!map.isMappedType() || map.getConstraintType() !== key || map.getNameType()) {
      return false;
    }
    // Look through the native instantiation to its actual source. A reduced
    // constraint/template alone cannot tell an ambient conditional from a
    // literal. Admit only [P in K]: V, without interpreting a type program.
    const declarations = map.getSymbol()?.declarations;
    const origin = declarations?.length === 1 ? declarations[0].resolve() : undefined;
    if (
      !origin ||
      !ts.isMappedTypeNode(origin) ||
      origin.nameType ||
      !origin.type ||
      !origin.typeParameter.constraint
    ) {
      return false;
    }
    if (ts.isMappedTypeNode(scope)) {
      return (
        scope === origin &&
        origin.typeParameter.constraint === arg &&
        closedScalar(operand(origin.type))
      );
    }
    const declaration = origin.parent;
    const name = ts.isTypeReferenceNode(scope) ? scope.typeName : scope.qualifier;
    const binding = name && p.checker.getSymbolAtLocation(name);
    const target =
      binding &&
      (binding.flags & SymbolFlags.Alias ? p.checker.getAliasedSymbol(binding) : binding);
    if (
      !target ||
      !ts.isTypeAliasDeclaration(declaration) ||
      declaration.type !== origin ||
      target !== p.checker.getSymbolAtLocation(declaration.name)
    ) {
      return false;
    }
    const actual = (node: ts.TypeNode) => {
      if (!ts.isTypeReferenceNode(node) || node.typeArguments?.length) {
        return;
      }
      const param = p.checker.getSymbolAtLocation(node.typeName)?.declarations[0]?.resolve();
      if (param && ts.isTypeParameterDeclaration(param) && param.parent === declaration) {
        const index = declaration.typeParameters?.indexOf(param) ?? -1;
        return scope.typeArguments?.[index];
      }
    };
    if (actual(origin.typeParameter.constraint) !== arg) {
      return false;
    }
    const value = actual(origin.type);
    return (
      closedScalar(origin.type) ||
      !!(
        value &&
        value !== arg &&
        closedScalar(operand(value)) &&
        p.checker.getTypeAtLocation(value) === map.getTemplateType()
      )
    );
  }
  function projectedOperands(node: ts.TypeNode, receiver: Type): readonly ts.Node[] | undefined {
    const n = operand(node, true);
    if (ts.isArrayTypeNode(n)) {
      return [n.elementType];
    }
    if (ts.isTupleTypeNode(n)) {
      return n.elements;
    }
    if (ts.isImportTypeNode(n)) {
      // An export= value is not necessarily a namespace. Its supplier can
      // select a different (even default-library) member in the two programs.
      const namespace = receiver.getSymbol();
      return n.isTypeOf && !n.qualifier && namespace && namespace.flags & SymbolFlags.Module
        ? (n.typeArguments ?? [])
        : undefined;
    }
    if (ts.isTypeQueryNode(n)) {
      const binding = p.checker.getSymbolAtLocation(n.exprName);
      const target =
        binding &&
        (binding.flags & SymbolFlags.Alias ? p.checker.getAliasedSymbol(binding) : binding);
      return target && target.flags & SymbolFlags.Module ? (n.typeArguments ?? []) : undefined;
    }
    return ts.isKeywordTypeNode(n) || ts.isLiteralTypeNode(n) ? [] : undefined;
  }
  function visitOperand(n: ts.Node, proven: boolean) {
    // Only this exact closed comparison's operands are hidden value shapes.
    // Do not carry the exemption into its result branches or a separate
    // referenced declaration. Named dependencies are still visited normally.
    const previous = inProvenOperand;
    inProvenOperand ||= proven;
    try {
      visit(n);
    } finally {
      inProvenOperand = previous;
    }
  }
  function visit(n: ts.Node) {
    if (hidden?.has(n)) {
      return;
    }
    if (ts.isTypeAliasDeclaration(n)) {
      const proven = closedResult(n);
      if (proven) {
        reduced.add(proven);
      }
    }
    // Ask for the actual type of declared values and public aliases. A
    // literal nested in a conditional, mapped key or generic argument is
    // not necessarily a value the consumer can observe.
    if (
      !inProvenOperand &&
      (ts.isTypeAliasDeclaration(n) ||
        ts.isVariableDeclaration(n) ||
        ts.isParameterDeclaration(n) ||
        ts.isPropertyDeclaration(n) ||
        ts.isPropertySignatureDeclaration(n) ||
        ts.isFunctionLike(n) ||
        ts.isIndexSignatureDeclaration(n)) &&
      n.type
    ) {
      exposed.push(n.type);
    }
    if (ts.isImportDeclaration(n) || ts.isImportEqualsDeclaration(n)) {
      // Uses below resolve through the alias. An exported require is itself public.
      if (
        ts.isImportEqualsDeclaration(n) &&
        ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Export
      ) {
        names.push(n.name);
      }
      return;
    }
    if (ts.isConditionalTypeNode(n)) {
      const source = operand(n.checkType);
      const target = operand(n.extendsType);
      const proven = reduced.has(n);
      if (
        closedScalar(source) &&
        ts.isTypeOperatorNode(target) &&
        target.operator === ts.SyntaxKind.KeyOfKeyword
      ) {
        const scalar = operand(target.type);
        if (proven || (closedScalar(scalar) && keys.selected(source, target, scalar))) {
          visitOperand(source, proven);
          visitOperand(scalar, proven);
          visit(n.trueType);
          visit(n.falseType);
          return;
        }
      }
      const scalarTuple = (t: ts.TypeNode) =>
        ts.isTupleTypeNode(t) && t.elements.every(closedScalar);
      if (!proven && !(scalarTuple(source) && scalarTuple(target))) {
        conditional(n);
      }
      // A named closed literal remains an operand, not a public value. Keep
      // unknown predicates and independently exported aliases on the full proof.
      visitOperand(
        closedScalar(source) && (closedScalar(target) || ts.isTypeLiteralNode(target))
          ? source
          : n.checkType,
        proven,
      );
      visitOperand(closedScalar(target) ? target : n.extendsType, proven);
      visit(n.trueType);
      visit(n.falseType);
      return;
    }
    if (ts.isTypeOperatorNode(n) && n.operator === ts.SyntaxKind.KeyOfKeyword) {
      const target = operand(n.type);
      if (ts.isTypeQueryNode(target)) {
        const s = p.checker.getSymbolAtLocation(target.exprName);
        if (s && intrinsicGlobal(p, s)) {
          globalKeys(s);
          return;
        }
      }
      keys.retain(n.type);
    }
    if (ts.isIndexedAccessTypeNode(n)) {
      // Bracket lookups have no declaration symbol. Ask the checker for the
      // actual member(s), including finite key aliases and globalThis values.
      const [receiver, index] = p.checker.getTypeAtLocation([n.objectType, n.indexType]);
      const keys = index.isUnionType() ? index.getTypes() : [index];
      const selected = keys.map((k) =>
        k.isStringLiteralType() || k.isNumberLiteralType()
          ? p.checker.getPropertyOfType(receiver, String(k.value))
          : undefined,
      );
      symbols.push(...selected);
      // A named lookup does not expose unrelated namespace exports or wrapper
      // members. Generic array methods can still depend on their element type.
      const operands = selected.every((s) => s?.declarations.length)
        ? projectedOperands(n.objectType, receiver)
        : undefined;
      for (const operand of operands ?? [n.objectType]) {
        visit(operand);
      }
      visit(n.indexType);
      return;
    }
    if (
      definitions.size &&
      ts.isTypeReferenceNode(n) &&
      !n.typeArguments?.length &&
      passiveMappedKey(n)
    ) {
      keySites++;
      return;
    }
    if (ts.isQualifiedName(n)) {
      names.push(n.right);
      return;
    }
    if (ts.isIdentifier(n) && !(ts.isModuleDeclaration(n.parent) && n.parent.name === n)) {
      names.push(n);
    }
    if (
      ts.isExportDeclaration(n) &&
      n.moduleSpecifier &&
      (!n.exportClause || ts.isNamespaceExport(n.exportClause))
    ) {
      names.push(n.moduleSpecifier);
    }
    if (ts.isImportTypeNode(n) && !n.qualifier && ts.isLiteralTypeNode(n.argument)) {
      // The resolver has no file for an ambient external module. The checker
      // still knows its exports, including an export= of a primitive value.
      const module = p.checker.getSymbolAtLocation(n.argument.literal);
      const assignment = module
        ?.getExports()
        .get(ts.escapeLeadingUnderscores(ts.InternalSymbolName.ExportEquals));
      if (assignment) {
        symbols.push(assignment);
      } else if (n.isTypeOf) {
        symbols.push(...p.checker.getPropertiesOfType(p.checker.getTypeAtLocation(n)));
      } else {
        symbols.push(module);
      }
    }
    if (ts.isArrayTypeNode(n) || ts.isTupleTypeNode(n)) {
      implicit.push(n);
    }
    n.forEachChild(visit);
  }
  visit(declaration);
  symbols.push(...p.checker.getSymbolAtLocation(names));
  for (const type of p.checker.getTypeAtLocation(implicit)) {
    // Anonymous tuples inherit the native global Array / ReadonlyArray; a
    // lexically shadowing interface is not that intrinsic.
    const owner = type.isTupleType()
      ? p.checker.resolveName(
          type.getTarget().readonly ? "ReadonlyArray" : "Array",
          SymbolFlags.Type,
        )
      : type.getSymbol();
    symbols.push(type.getAliasSymbol(), owner);
  }
  symbols.push(...boxedSuppliers(p, exposed, names.length + implicit.length + keySites));
  return symbols;
}

export function verifyPublicOwners(
  author: Project,
  consumer: Project,
  roots: readonly string[],
  producers: ReadonlyMap<string, ts.SourceFile>,
  fail: (reason: string) => never,
) {
  verifyOwnerDemands(
    author,
    consumer,
    roots,
    roots.map((name) => requireSourceFile(consumer.program, name)),
    (sf) =>
      consumer.program.isSourceFileDefaultLibrary(sf)
        ? author.program.getSourceFile(sf.fileName)
        : producers.get(sf.fileName),
    fail,
    "publication",
  );
}

/** A quote's native demand names its actual declaration, not a published
 * module root. In particular it cannot use the public-root-only reduction
 * shortcut. The caller admits its physical sources lazily. */
export function verifyContextOwners(
  author: Project,
  consumer: Project,
  demand: ts.Node,
  sourceOf: (sf: ts.SourceFile) => ts.SourceFile | undefined,
  fail: (reason: string) => never,
) {
  verifyOwnerDemands(author, consumer, [], [demand], sourceOf, fail, "context");
}

/** A context proof can reach an ordinary source's type-only declaration,
 * rather than the prospective public declaration that publication sees.
 * Do not walk implementation bodies or admit ordinary module namespaces
 * merely because their containing source remained in the project. */
export function contextOwnerDeclaration(declaration: ts.Node) {
  if (declaration.getSourceFile().isDeclarationFile) {
    return true;
  }
  for (let n: ts.Node | undefined = declaration; n && !ts.isSourceFile(n); n = n.parent) {
    if (ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) {
      return true;
    }
  }
  return false;
}

function verifyOwnerDemands(
  author: Project,
  consumer: Project,
  roots: readonly string[],
  demands: readonly ts.Node[],
  sourceOf: (sf: ts.SourceFile) => ts.SourceFile | undefined,
  fail: (reason: string) => never,
  mode: "publication" | "context",
) {
  const checked = new Set<NativeSymbol>();
  const pending: (NativeSymbol | undefined)[] = [];
  let globalNamesChecked = false;
  const definitions = new Map<NativeSymbol, ts.TypeAliasDeclaration>();
  const collect = (d: ts.Node) =>
    pending.push(
      ...references(
        consumer,
        d,
        (s) => wholeGlobals(s, false),
        conditional,
        selectedKey,
        closedResult,
        definitions,
      ),
    );
  const selectedKey = keyMembership(author, consumer, sourceOf, (s) => pending.push(s), fail);
  const closedResult = closedConditionalResults(author, consumer, roots, sourceOf, fail);
  const origins = new Map<string, { path: string | undefined; library: boolean }>();
  // Compare the members *selected* in both checkers. A still-loaded shared
  // declaration is not evidence that the producer selected it.
  function retainedMember(prior: NativeSymbol, s: NativeSymbol, scope: string) {
    if (prior.declarations.length !== s.declarations.length) {
      fail(`the native owner of ${scope}.${s.name} changed`);
    }
    let builtin = true;
    for (const [i, handle] of s.declarations.entries()) {
      const a = prior.declarations[i];
      let origin = origins.get(handle.path);
      if (!origin) {
        // Common pinned library handles need no syntax-tree walk.
        const library = !!(
          consumer.program.getSourceFileMetadataByPath(handle.path)?.isDefaultLibrary &&
          author.program.getSourceFileMetadataByPath(handle.path)?.isDefaultLibrary
        );
        let path: string | undefined = handle.path;
        if (!library) {
          const file = consumer.program.getSourceFileByPath(handle.path);
          path = file && sourceOf(file)?.path;
        }
        origin = { library, path };
        origins.set(handle.path, origin);
      }
      if (
        origin.path !== a.path ||
        (a.path === handle.path && (a.index !== handle.index || a.kind !== handle.kind))
      ) {
        fail(`the native declaration owner of ${scope}.${s.name} changed`);
      }
      builtin &&= origin.library;
    }
    if (!builtin) {
      pending.push(s);
    }
  }
  const conditional = conditionalOwners(
    author,
    consumer,
    (s) => pending.push(s),
    retainedMember,
    fail,
  );
  // Only a demand for the intrinsic globalThis *itself* exposes all value
  // names. An indexed or qualified read was already reduced to its member.
  function wholeGlobals(symbol: NativeSymbol, values: boolean) {
    if (!values && globalNamesChecked) {
      return;
    }
    const original = author.checker.resolveName("globalThis", SymbolFlags.Value);
    if (!original) {
      return fail("missing native globalThis owner");
    }
    const members = (p: Project, g: NativeSymbol) =>
      p.checker.getPropertiesOfType(p.checker.getTypeOfSymbol(g));
    const before = new Map(members(author, original).map((s) => [s.escapedName, s]));
    const after = members(consumer, symbol);
    if (before.size !== after.length) {
      fail("the native globalThis owner exposes different value names");
    }
    for (const s of after) {
      const prior = before.get(s.escapedName);
      if (!prior) {
        fail(`the native globalThis owner no longer exposes the same value names at ${s.name}`);
      }
      if (!values) {
        continue;
      }
      retainedMember(prior, s, "globalThis");
    }
    globalNamesChecked = true;
  }
  for (const demand of demands) {
    collect(demand);
  }
  while (pending.length) {
    const symbol = pending.pop();
    if (!symbol || checked.has(symbol)) {
      continue;
    }
    checked.add(symbol);
    const local = definitions.get(symbol);
    if (local) {
      // An unprojected occurrence demands the original whole declaration.
      collect(local);
    }
    if (intrinsicGlobal(consumer, symbol)) {
      wholeGlobals(symbol, true);
      continue;
    }
    if (symbol.flags & SymbolFlags.Alias) {
      pending.push(consumer.checker.getAliasedSymbol(symbol));
      continue;
    }
    let original: NativeSymbol | undefined;
    const owners: string[] = [];
    for (const handle of symbol.declarations) {
      const decl = handle.resolve();
      if (!decl) {
        fail(`missing native declaration owner of ${symbol.name}`);
      }
      const file = decl.getSourceFile();
      const library = consumer.program.getSourceFileMetadata(file.fileName)?.isDefaultLibrary;
      const source = sourceOf(file);
      if (!source) {
        fail(
          `the physical declaration owner of ${consumer.checker.getFullyQualifiedName(symbol)} changed to ${file.fileName}`,
        );
      }
      owners.push(source.fileName);
      if (!source.isDeclarationFile) {
        if (mode === "publication") {
          // Already visited at its native emitted root.
          continue;
        }
        if (!contextOwnerDeclaration(decl)) {
          fail(
            `an ordinary source dependency of ${symbol.name} is not a retained type-only declaration`,
          );
        }
        // The quote proof has no emitted roots. Continue with this actual
        // selected type declaration, including its implicit native owners.
      }
      if (ts.isSourceFile(decl)) {
        original ??= author.checker.getSymbolAtLocation(source);
        pending.push(...consumer.checker.getExportsOfModule(symbol));
        continue;
      }
      // A common physical declaration also anchors the reverse check. For
      // instance Array still exists if only the author's augmentation vanished.
      const name = ts.getNameOfDeclaration(decl);
      if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) {
        original ??= author.checker.getSymbolAtPosition(source.fileName, name.getStart());
      }
      if (!library) {
        collect(decl);
      }
    }
    if (original) {
      const before = original.declarations.map((d) => d.resolve()?.getSourceFile().fileName);
      if (before.length !== owners.length || before.some((n, i) => n !== owners[i])) {
        fail(`the merged physical declaration owners of ${symbol.name} changed`);
      }
    }
  }
}
