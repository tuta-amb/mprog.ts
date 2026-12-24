/** Follow references in the prospective public declarations, including native
 * bindings with no resolved filename. Never seed this walk from all @types
 * files or every export of a named import's package. */
import * as ts from "typescript/ast";
import { type Symbol as NativeSymbol, type Project, SymbolFlags } from "typescript/sync";
import { requireSourceFile } from "./native-project.ts";

function references(p: Project, declaration: ts.Node) {
  const names: ts.Node[] = [];
  const implicit: ts.Node[] = [];
  const symbols: (NativeSymbol | undefined)[] = [];
  function visit(n: ts.Node) {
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
    if (ts.isArrayTypeNode(n)) {
      implicit.push(n);
    }
    n.forEachChild(visit);
  }
  visit(declaration);
  symbols.push(...p.checker.getSymbolAtLocation(names));
  for (const type of p.checker.getTypeAtLocation(implicit)) {
    symbols.push(type.getAliasSymbol(), type.getSymbol());
  }
  return symbols;
}

export function verifyPublicOwners(
  author: Project,
  consumer: Project,
  roots: readonly string[],
  producers: ReadonlyMap<string, ts.SourceFile>,
  fail: (reason: string) => never,
) {
  const checked = new Set<NativeSymbol>();
  const pending = roots.flatMap((name) =>
    references(consumer, requireSourceFile(consumer.program, name)),
  );
  while (pending.length) {
    const symbol = pending.pop();
    if (!symbol || checked.has(symbol)) {
      continue;
    }
    checked.add(symbol);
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
      const source = library
        ? author.program.getSourceFile(file.fileName)
        : producers.get(file.fileName);
      if (!source) {
        fail(
          `the physical declaration owner of ${consumer.checker.getFullyQualifiedName(symbol)} changed to ${file.fileName}`,
        );
      }
      owners.push(source.fileName);
      if (!source.isDeclarationFile) {
        // Already visited at its native emitted root.
        continue;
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
        pending.push(...references(consumer, decl));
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
