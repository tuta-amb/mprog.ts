import * as ts from "typescript/ast";
import type { Checker, Project } from "typescript/sync";
import type { CaptureEdit, CaptureLedger } from "./capture.ts";
import type { RuntimeOccurrence } from "./capture-types.ts";
import { isMarked } from "./configured-native.ts";
import { type RuntimeEdge, runtimeImport, runtimeReference } from "./configured-runtime.ts";
import { requireSourceFile } from "./native-project.ts";

interface Link {
  readonly edge: RuntimeEdge;
  readonly origins: Set<string>;
}
function binding(checker: Checker, id: ts.Identifier) {
  return ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
    ? checker.getShorthandAssignmentValueSymbol(id.parent)
    : checker.getSymbolAtLocation(id);
}
function imported(sf: ts.SourceFile, alias: string) {
  const matches = sf.statements.filter(ts.isImportDeclaration).flatMap((s) => {
    const list = s.importClause?.namedBindings;
    return list && ts.isNamedImports(list)
      ? list.elements.filter((i) => i.name.text === alias)
      : [];
  });
  if (matches.length !== 1) {
    throw new Error(`${sf.fileName}: no unique generated runtime import for ${alias}`);
  }
  return matches[0];
}

/** Generated uses are first bound by the caller's real checker, then tracked by
 * the existing origin ledger across capture, duplication and pruning. Unused
 * value imports must be *removed*, even under verbatimModuleSyntax. */
export class ConfiguredImports {
  readonly #files = new Map<string, Map<string, Link>>();
  readonly #pending: { link: Link; start: number; end: number }[] = [];
  get edges(): RuntimeEdge[] {
    return [...this.#files.values()].flatMap((links) => [...links.values()].map((l) => l.edge));
  }
  stage(
    p: Project,
    caller: string,
    expression: string,
    offset: number,
    uses: readonly RuntimeOccurrence[],
    reserved: ReadonlySet<string>,
  ) {
    const links = this.#files.get(caller) ?? new Map<string, Link>();
    this.#files.set(caller, links);
    const added = new Set<string>();
    const declarations: string[] = [];
    for (const { ref, start, end } of uses) {
      const alias = expression.slice(start, end);
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end <= start ||
        end > expression.length ||
        !/^\$mprog\$runtime[1-9][0-9]*$/u.test(alias) ||
        reserved.has(alias)
      ) {
        throw new Error(`${ref.at}: invalid or colliding generated runtime reference`);
      }
      let link = links.get(alias);
      if (!link) {
        const spec = runtimeImport(p, ref, caller);
        declarations.push(
          `import { ${JSON.stringify(ref.exportName)} as ${alias} } from ${JSON.stringify(spec)};`,
        );
        link = { edge: { caller, alias, ref }, origins: new Set() };
        links.set(alias, link);
        added.add(alias);
      } else if (!added.has(alias) || JSON.stringify(link.edge.ref) !== JSON.stringify(ref)) {
        throw new Error(`${ref.at}: generated runtime name identifies two different imports`);
      }
      this.#pending.push({ link, start: offset + start, end: offset + end });
    }
    return declarations.length ? `\n${declarations.join("\n")}\n` : "";
  }
  verify(p: Project, ledger: CaptureLedger): void {
    for (const { link, start, end } of this.#pending) {
      const { caller, alias, ref } = link.edge;
      const sf = requireSourceFile(p.program, caller);
      const item = imported(sf, alias);
      const id = ts.getTokenAtPosition(sf, start);
      const local = p.checker.getSymbolAtLocation(item.name);
      const rebound = runtimeReference(p, item, ref.at);
      if (
        !ts.isIdentifier(id) ||
        id.text !== alias ||
        id.getStart() !== start ||
        id.end !== end ||
        !local ||
        local.id !== binding(p.checker, id)?.id ||
        rebound.exportName !== ref.exportName ||
        rebound.target !== ref.target ||
        JSON.stringify(rebound.declarations) !== JSON.stringify(ref.declarations)
      ) {
        throw new Error(`${ref.at}: generated value did not retain its native runtime declaration`);
      }
      link.origins.add(ledger.identity(caller, start));
    }
    this.#pending.length = 0;
  }
  prune(p: Project, ledger: CaptureLedger) {
    const removed = new Map<string, CaptureEdit[]>();
    for (const [caller, links] of this.#files) {
      const sf = requireSourceFile(p.program, caller);
      const bindings = new Map(
        [...links].map(([alias, link]) => {
          const item = imported(sf, alias);
          const symbol = p.checker.getSymbolAtLocation(item.name);
          if (!symbol) {
            throw new Error(`${link.edge.ref.at}: lost runtime import binding`);
          }
          const record = { item, symbol, link, live: false };
          return [alias, record] as const;
        }),
      );
      function visit(n: ts.Node) {
        if (ts.isImportDeclaration(n)) {
          return;
        }
        if (ts.isIdentifier(n)) {
          const site = bindings.get(n.text);
          if (site) {
            const original = site.link.origins.has(ledger.identity(caller, n.getStart()));
            const rebound = binding(p.checker, n)?.id === site.symbol.id;
            if (
              (original && !rebound) ||
              (rebound && !original && !ledger.hasCaptureAt(caller, n))
            ) {
              throw new Error(
                `${site.link.edge.ref.at}: surviving runtime use changed declaration or origin`,
              );
            }
            if (rebound) {
              site.live = true;
            }
          }
        }
        n.forEachChild(visit);
      }
      visit(sf);
      for (const [alias, { item, live }] of bindings) {
        if (live) {
          continue;
        }
        const stmt = item.parent.parent.parent;
        const edits = removed.get(caller) ?? [];
        edits.push({ start: stmt.getStart(), end: stmt.end, text: "" });
        removed.set(caller, edits);
        links.delete(alias);
      }
      if (!links.size) {
        this.#files.delete(caller);
      }
    }
    return removed;
  }
}

/** A previously used marked binding can become genuinely dead between two
 * applications. Retain live native aliases (including erased callable queries)
 * without introducing dead imports into a subsequent noUnusedLocals check. */
export function unusedMarkedImports(project: Project, source: ts.SourceFile): CaptureEdit[] {
  const imports = source.statements.filter(ts.isImportDeclaration).filter(isMarked);
  if (!imports.length) {
    return [];
  }
  const ids = new Set<number>();
  function visit(n: ts.Node) {
    if (ts.isImportDeclaration(n)) {
      return;
    }
    if (ts.isIdentifier(n)) {
      const s = binding(project.checker, n);
      if (s) {
        ids.add(s.id);
      }
    }
    n.forEachChild(visit);
  }
  visit(source);
  const edits: CaptureEdit[] = [];
  for (const stmt of imports) {
    const list = stmt.importClause?.namedBindings;
    if (!list || !ts.isNamedImports(list)) {
      continue;
    }
    const live = list.elements.map((i) => {
      const s = project.checker.getSymbolAtLocation(i.name);
      return !s || ids.has(s.id);
    });
    if (live.every(Boolean)) {
      continue;
    }
    if (!live.some(Boolean)) {
      edits.push({ start: stmt.getStart(), end: stmt.end, text: "export {};" });
      continue;
    }
    for (let i = 0; i < live.length; ) {
      if (live[i]) {
        i++;
        continue;
      }
      const first = i;
      while (i < live.length && !live[i]) {
        i++;
      }
      // Element.pos follows its preceding comma, keeping the untouched live
      // element's trivia and native declaration identity in the capture ledger.
      edits.push(
        i < live.length
          ? { start: list.elements[first].getStart(), end: list.elements[i].pos, text: "" }
          : { start: list.elements[first - 1].end, end: list.elements[i - 1].end, text: "" },
      );
    }
  }
  return edits;
}
