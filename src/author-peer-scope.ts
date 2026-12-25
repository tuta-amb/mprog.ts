/** Admission uses TS's bound statement lists, not an alternate annotation grammar.
 * A proof may declare a local type/typed variable or read its own binder with void;
 * it may not change control flow, initialize values, export names or shadow a binding. */
import * as ts from "typescript/ast";
import { type Symbol as NativeSymbol, type Project, SymbolFlags } from "typescript/sync";
import type { insertionPlan } from "./author-peer-transport.ts";
import { unsuppressedText } from "./compiler-proof.ts";

function atStatement(file: ts.SourceFile, position: number) {
  for (
    let n: ts.Node | undefined = ts.getTokenAtPosition(file, position);
    n?.parent;
    n = n.parent
  ) {
    const parent: ts.Node = n.parent;
    if (
      (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isModuleBlock(parent)) &&
      ts.isStatement(n) &&
      parent.statements.includes(n)
    ) {
      return { scope: parent, statement: n };
    }
  }
}
function anchor(file: ts.SourceFile, at: number) {
  const before = at ? atStatement(file, at - 1) : undefined;
  if (before?.statement.end === at) {
    return before;
  }
  const after = atStatement(file, at);
  // The first native statement can have leading trivia. The only earlier
  // boundary in its list is immediately inside the opening brace.
  if (
    after &&
    !ts.isSourceFile(after.scope) &&
    after.scope.statements[0] === after.statement &&
    after.statement.pos === at &&
    after.scope.getStart() + 1 === at
  ) {
    return after;
  }
  if (after?.statement.getStart() === at) {
    return after;
  }
  throw new Error("Author-peer annotation is not at a native lexical statement boundary");
}
// Cache facts only on the actual immutable original SourceFile, never a path.
const originalFacts = new WeakMap<ts.SourceFile, ReturnType<typeof scanOriginal>>();
function scanOriginal(file: ts.SourceFile) {
  const names = new Set<string>();
  function visit(n: ts.Node) {
    if (ts.isIdentifier(n)) {
      names.add(n.text);
    }
    n.forEachChild(visit);
  }
  visit(file);
  const directives: { at: number; filewide: boolean; token: ts.Node }[] = [];
  const checked = unsuppressedText(file);
  if (checked) {
    for (let i = 0; i < checked.length; i++) {
      if (checked.charCodeAt(i) !== file.text.charCodeAt(i)) {
        const filewide =
          file.text.slice(i, i + "@ts-nocheck".length).toLowerCase() === "@ts-nocheck";
        const token = ts.getTokenAtPosition(file, i);
        if (filewide && file.statements.length && i >= file.statements[0].getStart()) {
          continue;
        }
        if (!filewide && token.pos <= i && i < token.getStart()) {
          // Scan only the native token's known leading trivia. This cannot
          // mistake template/regexp data or explanatory prose for a directive.
          const scanner = ts.createScanner(
            true,
            file.languageVariant,
            file.text,
            token.pos,
            token.getStart() - token.pos,
          );
          scanner.scan();
          // The scanner reports the whole comment line, which can mention
          // another marker as explanatory text after the actual directive.
          if (
            !scanner
              .getCommentDirectives()
              ?.some(
                ({ range }) =>
                  range.pos <= i && i < range.end && file.text.indexOf("@", range.pos) === i,
              )
          ) {
            continue;
          }
        }
        directives.push({ at: i, filewide, token });
      }
    }
  }
  return { names, directives };
}
function originalEvidence(file: ts.SourceFile) {
  let facts = originalFacts.get(file);
  if (!facts) {
    facts = scanOriginal(file);
    originalFacts.set(file, facts);
  }
  return facts;
}
/** Only native directive trivia is eligible for diagnostic recovery. */
export function authorDirectiveOffsets(file: ts.SourceFile) {
  return originalEvidence(file).directives.map(({ at, filewide, token }) => {
    if (filewide || !(token.pos <= at && at < token.getStart())) {
      throw new Error("Cannot isolate the original author suppression");
    }
    return at;
  });
}
function preserveDirectives(
  facts: ReturnType<typeof scanOriginal>,
  sf: ts.SourceFile,
  plan: ReturnType<typeof insertionPlan>,
) {
  if (!facts.directives.length) {
    return;
  }
  const line = (n: number) => sf.getLineAndCharacterOfPosition(n).line;
  const ranges = plan.rows.map((r) => [
    line(r.end - r.text.trimStart().length),
    line(r.start + r.text.trimEnd().length - 1),
  ]);
  for (const { at, filewide, token } of facts.directives) {
    const pos = plan.move(at);
    const actual = ts.getTokenAtPosition(sf, pos);
    // A file directive can disable all witnesses. For a line directive,
    // retain its original following native token; even an insertion *after*
    // that token must not put a witness on the potentially suppressed line.
    if (
      filewide ||
      token.getStart() < at ||
      actual.kind !== token.kind ||
      actual.getStart() !== plan.move(token.getStart()) ||
      ranges.some(([lo, hi]) => lo <= line(actual.getStart()) && hi >= line(pos))
    ) {
      throw new Error("An original diagnostic suppression can reach this author-peer annotation");
    }
  }
}
export function checkAnnotationScopes(
  base: Project,
  peer: Project,
  original: ts.SourceFile,
  source: ts.SourceFile,
  plan: ReturnType<typeof insertionPlan>,
) {
  // Never accept a diagnostic directive introduced by the proof itself.
  // The existing native-token check leaves literal data spelling it alone.
  if (plan.rows.some((row) => row.text.includes("@"))) {
    const checked = unsuppressedText(source);
    if (checked && plan.rows.some((row) => checked.slice(row.start, row.end) !== row.text)) {
      throw new Error("An author-peer annotation contains a diagnostic suppression");
    }
  }
  const facts = originalEvidence(original);
  preserveDirectives(facts, source, plan);
  const introduced = new Set<NativeSymbol>();
  for (const row of plan.rows) {
    const surrounding = anchor(original, row.at);
    const pos = row.start + row.text.length - row.text.trimStart().length;
    const end = row.start + row.text.trimEnd().length;
    const first = atStatement(source, pos);
    if (
      !first ||
      first.statement.getStart() !== pos ||
      first.scope.kind !== surrounding.scope.kind ||
      (!ts.isSourceFile(first.scope) &&
        (first.scope.getStart() !== plan.move(surrounding.scope.getStart()) ||
          first.scope.end !== plan.move(surrounding.scope.end - 1) + 1))
    ) {
      throw new Error("Author-peer annotation did not retain its native lexical scope");
    }
    const bind = (n: ts.VariableDeclaration | ts.TypeAliasDeclaration) => {
      if (
        !ts.isIdentifier(n.name) ||
        facts.names.has(n.name.text) ||
        base.checker.resolveName(
          n.name.text,
          SymbolFlags.Value | SymbolFlags.Type | SymbolFlags.Namespace,
          surrounding.statement,
        )
      ) {
        throw new Error("Author-peer binding would change an existing name");
      }
      const s = peer.checker.getSymbolAtLocation(n.name);
      if (s?.declarations.length !== 1 || s.declarations[0].resolve() !== n) {
        throw new Error("Author-peer annotation has no unique native binding");
      }
      introduced.add(s);
    };
    let cursor = pos;
    const statements = first.scope.statements;
    for (let i = statements.indexOf(first.statement); i < statements.length; i++) {
      const statement = statements[i];
      if (statement.end > end || source.text.slice(cursor, statement.getStart()).trim()) {
        break;
      }
      if (
        ts.isVariableStatement(statement) &&
        !statement.modifiers?.length &&
        statement.declarationList.flags & ts.NodeFlags.Let &&
        statement.declarationList.declarations.every((d) => d.type && !d.initializer)
      ) {
        statement.declarationList.declarations.forEach(bind);
      } else if (ts.isTypeAliasDeclaration(statement) && !statement.modifiers?.length) {
        bind(statement);
      } else if (
        ts.isExpressionStatement(statement) &&
        ts.isVoidExpression(statement.expression) &&
        ts.isIdentifier(statement.expression.expression)
      ) {
        const s = peer.checker.getSymbolAtLocation(statement.expression.expression);
        if (!s || !introduced.has(s)) {
          throw new Error("Author-peer read is not its own annotation");
        }
      } else {
        throw new Error("An author peer may only insert lexical annotations");
      }
      cursor = statement.end;
      if (cursor === end) {
        break;
      }
    }
    if (cursor !== end) {
      throw new Error("An author-peer insertion crosses an annotation boundary");
    }
  }
}
