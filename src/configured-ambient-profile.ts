/** Native declarations contributing to a project's ambient scope. Module
 * resolution alone cannot identify an implicit global type supplier. */
import * as ts from "typescript/ast";
import {
  type Symbol as NativeSymbol,
  type NodeHandle,
  type Project,
  SymbolFlags,
} from "typescript/sync";
import { requireSourceFile } from "./native-project.ts";

export function ambientContributors(
  p: Project,
  compilerOwned: (sf: ts.SourceFile) => boolean = (sf) => !!sf.contentMapper,
) {
  return p.program.getSourceFileNames().filter((name) => {
    const sf = requireSourceFile(p.program, name);
    return (
      !sf.canonicalSourceFileName &&
      !compilerOwned(sf) &&
      (sf.moduleAugmentations.length ||
        sf.ambientModuleNames.length ||
        (!sf.externalModuleIndicator && !sf.commonJsModuleIndicator))
    );
  });
}

/** The syntax tells us which actual value names an import or re-export links;
 * a namespace or star deliberately covers the whole module. */
function bindings(stmt: ts.Node): [string, ts.Node][] | undefined {
  const entries: [string, ts.Node][] = [];
  let list: ts.NamedImportBindings | ts.NamedExportBindings | undefined;
  if (ts.isImportDeclaration(stmt)) {
    const clause = stmt.importClause;
    if (!clause || ts.isTypeOnlyImportDeclaration(clause)) {
      return entries;
    }
    if (clause.name) {
      entries.push(["default", clause.name]);
    }
    list = clause.namedBindings;
    if (!list) {
      return entries;
    }
  } else if (ts.isExportDeclaration(stmt)) {
    if (stmt.isTypeOnly) {
      return entries;
    }
    list = stmt.exportClause;
  }
  if (!list || !(ts.isNamedImports(list) || ts.isNamedExports(list))) {
    return;
  }
  for (const item of list.elements) {
    if (!item.isTypeOnly) {
      entries.push([(item.propertyName ?? item.name).text, item.name]);
    }
  }
  return entries;
}
export function namedValues(stmt: ts.Node): readonly string[] | undefined {
  return bindings(stmt)?.map(([name]) => name);
}
function selected(
  p: Project,
  spec: ts.StringLiteralLikeNode,
  wanted: ReadonlySet<string> | undefined,
): readonly (NativeSymbol | undefined)[] {
  const names = bindings(spec.parent);
  if (names) {
    return p.checker.getSymbolAtLocation(
      names.filter(([name]) => !wanted || wanted.has(name)).map(([, node]) => node),
    );
  }
  const target = p.program.getResolvedModuleFromModuleSpecifier(spec);
  const file = target && p.program.getSourceFile(target.resolvedFileName);
  const module = file && p.checker.getSymbolAtLocation(file);
  return module
    ? p.checker.getExportsOfModule(module).filter((s) => !wanted || wanted.has(s.name))
    : [];
}

function uses(p: Project, declaration: ts.Node) {
  const syntax: ts.Node[] = [];
  const implicit: ts.Node[] = [];
  function visit(n: ts.Node) {
    if (ts.isIdentifier(n)) {
      syntax.push(n);
    }
    // This includes implicit owners such as array notation and a whole
    // imported module type, neither of which names its container.
    if (ts.isTypeNode(n)) {
      implicit.push(n);
    }
    n.forEachChild(visit);
  }
  visit(declaration);
  const result = p.checker.getSymbolAtLocation(syntax);
  for (const type of p.checker.getTypeAtLocation(implicit)) {
    result.push(type.getAliasSymbol(), type.getSymbol());
  }
  return result;
}

/** Only when the native explicit or ambient dependency graphs differ: follow
 * the actual declarations reachable from the selected names. No structural type printer
 * or comparison of opaque symbol/type IDs across checkers. */
export function verifySelectedDeclarations(
  base: Project,
  next: Project,
  left: ts.StringLiteralLikeNode,
  right: ts.StringLiteralLikeNode,
  checked: Set<string>,
  fail: (reason: string) => never,
  wanted?: ReadonlySet<string>,
): void {
  verifyDeclarationFamilies(
    base,
    next,
    selected(base, left, wanted),
    selected(next, right, wanted),
    checked,
    fail,
    left.text,
  );
}

/** The same native family worklist also supports a directly bound global
 * type demand. Its caller may require stronger source admission on every
 * reached declaration; no mapper-owned companion is then silently omitted. */
export function verifyDeclarationFamilies(
  base: Project,
  next: Project,
  before: readonly (NativeSymbol | undefined)[],
  after: readonly (NativeSymbol | undefined)[],
  checked: Set<string>,
  fail: (reason: string) => never,
  label: string,
  admit?: (a: ts.Node, b: ts.Node) => boolean,
): void {
  const pending: [NodeHandle, NodeHandle][] = [];
  const seen = new Set<string>();
  function family(p: Project, symbol: NativeSymbol | undefined) {
    const target =
      symbol && symbol.flags & SymbolFlags.Alias ? p.checker.getAliasedSymbol(symbol) : symbol;
    return (target?.declarations ?? []).filter((d) => {
      // A mapped callable's generated type-only namespace is editor metadata,
      // not another public signature or a required executable declaration.
      if (admit || d.kind !== ts.SyntaxKind.ModuleDeclaration) {
        return true;
      }
      return !d.resolve()?.getSourceFile().contentMapper?.startsWith("mprog.ts@");
    });
  }
  function compare(
    a: readonly (NativeSymbol | undefined)[],
    b: readonly (NativeSymbol | undefined)[],
  ) {
    if (a.length !== b.length) {
      fail(`the ambient declaration bindings for ${label} changed`);
    }
    for (const [index, symbol] of a.entries()) {
      if (admit && !!symbol !== !!b[index]) {
        fail(`the ambient declaration bindings for ${label} changed`);
      }
      const old = family(base, symbol);
      const now = family(next, b[index]);
      if (old.length !== now.length) {
        fail(`the merged native declarations of ${symbol?.name ?? label} changed`);
      }
      for (const [i, d] of old.entries()) {
        const other = now[i];
        if (d.path !== other.path || d.index !== other.index || d.kind !== other.kind) {
          fail(
            `${symbol?.name ?? label} changed declaration owner from ${d.path} to ${other.path}`,
          );
        }
        const key = JSON.stringify([d.path, d.index]);
        if (!checked.has(key) && !seen.has(key)) {
          seen.add(key);
          pending.push([d, other]);
        }
      }
    }
  }
  compare(before, after);
  while (pending.length) {
    const handles = pending.pop();
    if (!handles) {
      break;
    }
    // Fail closed for a broad namespace rather than infer its ambient meaning.
    if (seen.size > 30000) {
      fail("the selected ambient declaration family exceeds the native evidence budget");
    }
    const a = handles[0].resolve();
    const b = handles[1].resolve();
    if (!a || !b || a.getText() !== b.getText() || (admit && !admit(a, b))) {
      fail("the selected ambient declaration source changed");
    }
    compare(uses(base, a), uses(next, b));
  }
  for (const key of seen) {
    checked.add(key);
  }
}
