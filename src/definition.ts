/** Static .tmacro compilation. This module knows nothing about executing builders. */

import * as ast from "typescript/ast";
import { type Diagnostic, flattenDiagnosticMessage } from "typescript/sync";
import { META_SPECIFIER } from "./ambient.ts";
import { checkMacroContract, MacroContractError, type MacroShim } from "./compiler-shim.ts";
import type { OrdinaryDependency } from "./configured-host-loader.ts";
import {
  type DefinitionDiagnostic,
  type DefinitionLocation,
  MacroDefinitionError,
} from "./definition-diagnostic.ts";
import { hostCalls } from "./host-calls.ts";
import { type HostProject, type HostSource, hostSources, openHostProject } from "./host-project.ts";
import { verifyResidual } from "./host-residual.ts";
import { requireSourceFile } from "./native-project.ts";
import { authorQuoteContexts, type QuoteContext } from "./quote-context.ts";
import { analyzeStaging, privateRuntimeName, type Rewrite, SourceMap } from "./staging.ts";

function isWriteTarget(n: ast.Identifier): boolean {
  let target: ast.Node = n;
  for (let p = target.parent; p; p = target.parent) {
    if (ast.isBinaryExpression(p) && p.left === target) {
      return ast.isAssignmentOperator(p.operatorToken.kind);
    }
    if (
      (ast.isPrefixUnaryExpression(p) || ast.isPostfixUnaryExpression(p)) &&
      p.operand === target
    ) {
      return (
        p.operator === ast.SyntaxKind.PlusPlusToken || p.operator === ast.SyntaxKind.MinusMinusToken
      );
    }
    if ((ast.isForOfStatement(p) || ast.isForInStatement(p)) && p.initializer === target) {
      return true;
    }
    if (
      ast.isParenthesizedExpression(p) ||
      ast.isArrayLiteralExpression(p) ||
      ast.isObjectLiteralExpression(p) ||
      ast.isShorthandPropertyAssignment(p) ||
      ast.isSpreadElement(p) ||
      ast.isSpreadAssignment(p) ||
      (ast.isPropertyAssignment(p) && p.initializer === target)
    ) {
      target = p;
      continue;
    }
    return false;
  }
  return false;
}

export function analyzeHostDefinition(project: HostProject, unit: HostSource) {
  const { key: filename, source, path: CHECK, projection } = unit;
  const { program, checker, meta, metaSource } = project;
  const file = requireSourceFile(program, CHECK);
  const META = meta.fileName;
  const sources = new Map([[filename, source]]);
  if (projection.diagnostics.length) {
    throw new MacroDefinitionError(
      projection.diagnostics.map((d) => ({
        ...d,
        code: "MP_READ",
        file: filename,
        related: [],
      })),
      sources,
    );
  }
  const map = new SourceMap(projection.spans);
  const authored = (pos: number, end: number, message: string): DefinitionLocation => {
    const start = map.closestSource(pos);
    const last = end > pos && map.fromGenerated(end - 1);
    // Synthetic gaps are anchors, not editable ranges. In particular avoid
    // spanning unrelated authored code when a projected witness was relocated.
    const length =
      last && last.start >= start && last.start - start < end - pos ? last.start + 1 - start : 0;
    return { file: filename, start, length, message };
  };
  sources.set(META_SPECIFIER, metaSource);
  function nativeLocation(d: Diagnostic): DefinitionLocation {
    const message = flattenDiagnosticMessage(d, "\n");
    if (!d.fileName || d.fileName === file.fileName) {
      return authored(d.pos, d.end, message);
    }
    return {
      file: d.fileName === META ? META_SPECIFIER : d.fileName,
      start: d.pos,
      length: d.end - d.pos,
      message,
    };
  }
  const nativeDiagnostics = (list: readonly Diagnostic[]): DefinitionDiagnostic[] =>
    list.map((d) => ({
      ...nativeLocation(d),
      code: `TS${d.code}`,
      related: (d.relatedInformation ?? []).map(nativeLocation),
    }));
  const projectDiagnostics = nativeDiagnostics([
    ...program.getGlobalDiagnostics(),
    ...program.getProgramDiagnostics(),
  ]);
  const syntax = nativeDiagnostics(program.getSyntacticDiagnostics([CHECK, META]));
  // A malformed tree cannot safely drive symbol checks. A valid tree in an
  // incomplete program still can: keep graph, contract, stage and native facts.
  if (syntax.length) {
    throw new MacroDefinitionError([...syntax, ...projectDiagnostics], sources);
  }

  const runtimeName = privateRuntimeName(file);
  const imports: Rewrite[] = [];
  const dependencies = new Set<string>();
  const bindings: string[] = [];
  const diagnostics: DefinitionDiagnostic[] = [];
  const loaderBlockers: DefinitionDiagnostic[] = [];
  const ordinary: OrdinaryDependency[] = [];
  const loadOrder: ({ macro: string } | { ordinary: number })[] = [];
  const ordinaryReads: Rewrite[] = [];
  const buildReferences = new Map<number, { node: ast.Identifier; offset: number }[]>();
  // A marked import used exclusively as generated application syntax is not
  // a build-time dependency: discarded syntax cannot initialize that module.
  const buildUses = new Set<number>();
  const quoteUses = new Set<number>();
  function read(n: ast.Node) {
    if (ast.isImportDeclaration(n) || n.getStart() >= projection.implementationEnd) {
      return;
    }
    if (
      ast.isIdentifier(n) &&
      !ast.isPartOfTypeNode(n) &&
      !ast.isQualifiedName(n.parent) &&
      !ast.isTypeQueryNode(n.parent)
    ) {
      const span = map.fromGenerated(n.getStart());
      const symbol = ast.isShorthandPropertyAssignment(n.parent)
        ? checker.getShorthandAssignmentValueSymbol(n.parent)
        : checker.getSymbolAtLocation(n);
      if (span && symbol) {
        (span.stage === 0 ? buildUses : quoteUses).add(symbol.id);
        if (span.stage === 0) {
          const list = buildReferences.get(symbol.id) ?? [];
          list.push({ node: n, offset: span.start });
          buildReferences.set(symbol.id, list);
        }
      }
    }
    n.forEachChild(read);
  }
  read(file);
  for (const stmt of file.statements) {
    // The projection's own type helpers are not authored import edges.
    if (stmt.getStart() >= projection.implementationEnd) {
      break;
    }
    if (
      ast.isImportDeclaration(stmt) &&
      ast.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === META_SPECIFIER &&
      !stmt.attributes
    ) {
      const clause = stmt.importClause;
      // The package is compile-only. Keep checked binding names but never
      // ask JavaScript to load a fictitious runtime package at invocation.
      if (!clause || clause.name) {
        diagnostics.push({
          ...authored(
            stmt.getStart(),
            stmt.end,
            "Use a named or namespace import from mprog.ts/meta.",
          ),
          code: "MP_IMPORT",
          related: [],
        });
        continue;
      }
      const named = clause.namedBindings;
      if (!ast.isTypeOnlyImportDeclaration(clause) && named) {
        if (ast.isNamespaceImport(named)) {
          bindings.push(`const ${named.name.getText()} = ${runtimeName}.meta;`);
        } else {
          for (const element of named.elements) {
            const imported = (element.propertyName ?? element.name).text;
            if (
              !element.isTypeOnly &&
              (imported === "getTypeArg" || imported === "freshIdentifier")
            ) {
              bindings.push(`const ${element.name.getText()} = ${runtimeName}.meta.${imported};`);
            }
          }
        }
      }
      imports.push({
        start: map.closestSource(stmt.getStart()),
        end: map.closestSource(stmt.end),
        text: "",
      });
    } else if (
      ast.isImportDeclaration(stmt) &&
      ast.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.attributes?.attributes.length === 1 &&
      stmt.attributes.attributes[0].name.text === "type" &&
      ast.isStringLiteral(stmt.attributes.attributes[0].value) &&
      stmt.attributes.attributes[0].value.text === "macro" &&
      stmt.importClause &&
      !stmt.importClause.name &&
      stmt.importClause.namedBindings &&
      ast.isNamedImports(stmt.importClause.namedBindings)
    ) {
      const target = project.imported(stmt.moduleSpecifier);
      if (!target) {
        diagnostics.push({
          ...authored(
            stmt.getStart(),
            stmt.end,
            "The marked builder import did not resolve to a checked macro definition.",
          ),
          code: "MP_IMPORT",
          related: [],
        });
        continue;
      }
      if (!ast.isTypeOnlyImportDeclaration(stmt.importClause)) {
        for (const item of stmt.importClause.namedBindings.elements) {
          const symbol = checker.getSymbolAtLocation(item.name);
          if (!item.isTypeOnly && symbol && buildUses.has(symbol.id)) {
            if (!dependencies.has(target.key)) {
              dependencies.add(target.key);
              loadOrder.push({ macro: target.key });
            }
            bindings.push(
              `const ${item.name.getText()}=${runtimeName}.binding(${JSON.stringify(target.key)},${JSON.stringify((item.propertyName ?? item.name).text)});`,
            );
          }
        }
      }
      imports.push({
        start: map.closestSource(stmt.getStart()),
        end: map.closestSource(stmt.end),
        text: "",
      });
    } else if (
      project.configured &&
      ast.isImportDeclaration(stmt) &&
      !stmt.attributes?.attributes.some(
        (a) => a.name.text === "type" && ast.isStringLiteral(a.value) && a.value.text === "macro",
      )
    ) {
      const clause = stmt.importClause;
      const values: { name: ast.Identifier; exportName: string | null }[] = [];
      if (clause && !ast.isTypeOnlyImportDeclaration(clause)) {
        if (clause.name) {
          values.push({ name: clause.name, exportName: "default" });
        }
        const list = clause.namedBindings;
        if (list && ast.isNamespaceImport(list)) {
          values.push({ name: list.name, exportName: null });
        } else if (list) {
          for (const item of list.elements) {
            if (!item.isTypeOnly) {
              values.push({ name: item.name, exportName: (item.propertyName ?? item.name).text });
            }
          }
        }
      }
      const isTypeOnly = clause && ast.isTypeOnlyImportDeclaration(clause);
      const verbatim = program.getCompilerOptions().verbatimModuleSyntax;
      const buildValues = values.flatMap((v) => {
        const s = checker.getSymbolAtLocation(v.name);
        if (!s) {
          return [];
        }
        const actual = buildUses.has(s.id);
        // Quote-only refs belong to the application. Other unused bindings
        // obey the configured native import elision mode.
        if (actual || (verbatim && !quoteUses.has(s.id))) {
          return [{ ...v, id: s.id }];
        }
        return [];
      });
      // Explicit side-effect imports always load; inline type-only imports
      // under verbatimModuleSyntax retain an empty ESM import.
      if (!isTypeOnly && (!clause || buildValues.length || (!values.length && verbatim))) {
        const start = map.closestSource(stmt.getStart());
        const lines = source.slice(0, start).split(/\r\n|[\r\n\u2028\u2029]/u);
        const at = `${filename}:${lines.length}:${lines[lines.length - 1].length + 1}`;
        try {
          const load = project.configured.ordinaryDependency(
            stmt,
            at,
            buildValues.map((v) => v.exportName),
          );
          const index = ordinary.push(load) - 1;
          loadOrder.push({ ordinary: index });
          for (const value of buildValues) {
            for (const reference of buildReferences.get(value.id) ?? []) {
              const n = reference.node;
              if (isWriteTarget(n)) {
                throw new Error("An ordinary ESM import is a read-only binding.");
              }
              const end = reference.offset + n.getWidth();
              const raw = source.slice(reference.offset, end);
              const key = ast.isShorthandPropertyAssignment(n.parent)
                ? `${n.text === "__proto__" ? '["__proto__"]' : raw}: `
                : "";
              ordinaryReads.push({
                start: reference.offset,
                end,
                text: `${key}(${runtimeName}.ordinary(${index},${JSON.stringify(value.exportName)}))`,
              });
            }
          }
        } catch (error) {
          loaderBlockers.push({
            ...authored(
              stmt.getStart(),
              stmt.end,
              error instanceof Error ? error.message : String(error),
            ),
            code: "MP_IMPORT",
            related: [],
          });
        }
      }
      imports.push({
        start: map.closestSource(stmt.getStart()),
        end: map.closestSource(stmt.end),
        text: "",
      });
    } else if (
      ast.isImportDeclaration(stmt) ||
      ast.isImportEqualsDeclaration(stmt) ||
      (ast.isExportDeclaration(stmt) && stmt.moduleSpecifier)
    ) {
      diagnostics.push({
        ...authored(
          stmt.getStart(),
          stmt.end,
          "Use a named marked import for a builder dependency, or import the compile-time API from mprog.ts/meta.",
        ),
        code: "MP_IMPORT",
        related: [],
      });
    }
  }
  const semantics = analyzeStaging(
    filename,
    map,
    file,
    checker,
    meta,
    runtimeName,
    projection,
    source,
    (n, start) => verifyResidual(project, unit, n, start),
    project.configured?.runtimeImport,
  );
  const host = hostCalls(project, unit, file, map, runtimeName);
  diagnostics.push(...semantics.diagnostics, ...host.diagnostics);
  let contract: MacroShim | undefined;
  try {
    contract = checkMacroContract(
      file,
      checker,
      meta,
      program,
      project.configured ? projection.implementationEnd : undefined,
    );
  } catch (error) {
    if (!(error instanceof MacroContractError)) {
      throw error;
    }
    for (const issue of error.issues) {
      diagnostics.push({
        ...authored(issue.projectedStart, issue.projectedStart + issue.length, issue.message),
        code: "MP_CONTRACT",
        related: [],
      });
    }
  }
  diagnostics.push(
    ...projectDiagnostics,
    ...nativeDiagnostics(program.getSemanticDiagnostics([CHECK, META])),
  );
  if (diagnostics.length || !contract) {
    throw new MacroDefinitionError(diagnostics, sources);
  }
  const dataContexts = new Map<number, QuoteContext>();
  const contexts = authorQuoteContexts(project, unit, dataContexts);
  const locations = new Map<string, string>();
  for (const stmt of file.statements) {
    if (
      ast.isFunctionDeclaration(stmt) &&
      stmt.name &&
      Object.hasOwn(contract.typeParams, stmt.name.text)
    ) {
      const offset = map.closestSource(stmt.name.getStart());
      const lines = source.slice(0, offset).split(/\r\n|[\n\r\u2028\u2029]/u);
      locations.set(
        stmt.name.text,
        `${filename}:${lines.length}:${lines[lines.length - 1].length + 1}`,
      );
    }
  }
  return {
    contract,
    lowering: {
      edits: [...imports, ...ordinaryReads, ...semantics.edits, ...host.edits],
      meta: (...args: Parameters<typeof semantics.meta>) => ({
        ...semantics.meta(...args),
        context: contexts.get(args[0]),
        holeContexts: args[2].map((h) => dataContexts.get(h.start) ?? null),
      }),
      runtimeName,
      rewriteReflect: false,
    },
    bindings,
    locations,
    dependencies: [...dependencies],
    loaderBlockers,
    ordinary,
    loadOrder,
    calls: host.calls,
  };
}

/** Check every public macro, used or unused, without compiling or invoking JS. */
export function checkMacroDefinition(filename: string, source: string) {
  const sources = hostSources(new Map([[filename, source]]));
  using project = openHostProject(sources, filename);
  return analyzeHostDefinition(project, project.root).contract;
}
