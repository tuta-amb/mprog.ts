/**
 * Two delimiters, no TypeScript grammar of our own. Read each island under a
 * native lexical goal, replace its children by atomic operands, then ask a
 * no-lib native Program to certify the whole form. A recovery AST can guide a
 * search or an editor, but cannot certify anything for the compiler.
 */

import * as ast from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { API } from "typescript/sync";
import { firstProject, requireSourceFile } from "./native-project.ts";

export type Slot = "expr" | "stmt" | "type" | "ident";
export interface Range {
  start: number;
  end: number;
}
interface Delimited extends Range {
  bodyStart: number;
  bodyEnd: number;
  children: Region[];
}
export interface QuoteRegion extends Delimited {
  tag: "quote";
  kind: "expr" | "stmt";
  holes: HoleRegion[];
  /** Terminate a trailing ASI statement before inserting this list elsewhere. */
  trailingTerminator?: boolean;
  /** One optional terminator, never part of an expression handed to TS. */
  inertSemicolon?: number;
}
export interface HoleRegion extends Delimited {
  tag: "hole";
  category: Slot;
  /** Native statement neighbors, meaningful only in a statement-list slot. */
  leadingTerminator?: boolean;
  statementSemicolon?: number;
  /** A bare generated call would itself become the operand of `new`. */
  groupCall?: boolean;
}
export type Region = QuoteRegion | HoleRegion;
export interface ProjectionDiagnostic {
  start: number;
  length: number;
  message: string;
}

type Goal = "file" | "expr" | "stmt";
type Stage = "macro" | "target";
interface Frame {
  end: number;
  bodyEnd: number;
  children: Region[];
  diagnostics: ProjectionDiagnostic[];
  complete: boolean;
  parsed: boolean;
  trailingTerminator?: boolean;
  inertSemicolon?: number;
}
const K = ast.SyntaxKind;
const file = "/__mprog_reader.ts";
const exprPrefix = "const __fragment = (\n";
const exprSuffix = "\n);";

function prefix(goal: Goal) {
  return goal === "expr" ? exprPrefix : "";
}

function each(root: ast.Node, visit: (node: ast.Node) => void) {
  function walk(n: ast.Node) {
    visit(n);
    n.forEachChild(walk);
  }
  walk(root);
}

/** Native facts relevant to the *two delimiters*, not a second TS lexer. */
interface LexicalFacts {
  regex: Set<number>;
  ordinaryName: Set<number>;
}
function factsIn(root: ast.Node, origin: number): LexicalFacts {
  const regex = new Set<number>();
  const ordinaryName = new Set<number>();
  each(root, (n) => {
    if (ast.isRegularExpressionLiteral(n)) {
      regex.add(origin + n.getStart());
    }
    if (!ast.isIdentifier(n) || n.text !== "quote") {
      return;
    }
    const p = n.parent;
    if (
      ("name" in p && p.name === n) ||
      ast.isQualifiedName(p) ||
      ast.isTypeNode(p) ||
      ast.isBreakOrContinueStatement(p) ||
      ast.isImportEqualsDeclaration(p) ||
      (ast.isExpressionWithTypeArguments(p) && ast.isHeritageClause(p.parent))
    ) {
      ordinaryName.add(origin + n.getStart());
    }
  });
  return { regex, ordinaryName };
}
function lexicalFacts(api: API, text: string, origin: number) {
  using lease = api.createSourceFile(file, text);
  return factsIn(lease.sourceFile, origin);
}
interface Observed {
  slash: Map<number, boolean>;
  ordinary: Set<number>;
}
/** The parser, not a newline or preceding token, decides whether a hole is
 * an independent statement-list element. Single-statement bodies aren't lists. */
function statementList(stmt: ast.Statement) {
  const p = stmt.parent;
  if (
    ast.isBlock(p) ||
    ast.isModuleBlock(p) ||
    ast.isSourceFile(p) ||
    ast.isCaseClause(p) ||
    ast.isDefaultClause(p)
  ) {
    return p.statements;
  }
}

function slotFor(n: ast.Identifier): Slot | undefined {
  const p = n.parent;
  if (ast.isTypeReferenceNode(p) && p.typeName === n && !p.typeArguments?.length) {
    return "type";
  }
  if (ast.isExpressionStatement(p) && statementList(p)?.includes(p)) {
    return "stmt";
  }
  if ("name" in p && p.name === n) {
    if (
      ast.isVariableDeclaration(p) ||
      ast.isParameterDeclaration(p) ||
      ast.isBindingElement(p) ||
      ast.isFunctionDeclaration(p) ||
      ast.isFunctionExpression(p) ||
      ast.isClassDeclaration(p) ||
      ast.isClassExpression(p) ||
      ast.isTypeParameterDeclaration(p) ||
      ast.isTypeAliasDeclaration(p) ||
      ast.isInterfaceDeclaration(p) ||
      ast.isEnumDeclaration(p)
    ) {
      return "ident";
    }
    return; // A property name is not a binding. Computed keys can be expressions.
  }
  return "expr";
}

/** Spaces are position preserving, not a tokenization strategy. Children are
 * keyed by the position of their stand-in, so no authored name can alias it.
 * Internal line breaks vanish with the operand, never move outside it as ASI.
 * A quote starts with an identifier, not a parenthesis that could join the
 * preceding statement across a newline. Its call node certifies an expression. */
function standIn(region: Region) {
  return (region.tag === "quote" ? "x()" : " x").padEnd(region.end - region.start, " ");
}

function parseNative(api: API, text: string) {
  return api.createSnapshot({
    fileSystem: createFileSystem([[file, text]]),
    createPrograms: [
      {
        rootFiles: [file],
        compilerOptions: { noLib: true, types: [], target: ast.ScriptTarget.ESNext },
      },
    ],
  });
}

/** A bare identifier is also legal in labels, binding keys and type queries.
 * Ask the parser whether a real call can occupy each prospective expression
 * slot. Requiring the exact callee node and zero parse errors catches recovery
 * and property names without reproducing a list of TypeScript expression rules. */
function certifyExpressions(api: API, text: string, origin: number, holes: HoleRegion[]) {
  if (!holes.length) {
    return [];
  }
  let cursor = 0;
  const parts: string[] = [];
  const wanted = new Map<number, HoleRegion>();
  for (const h of holes) {
    const at = h.start - origin;
    const width = h.end - h.start;
    if (width < 4) {
      return [{ start: h.start, length: 2, message: "Expected a complete splice operand." }];
    }
    parts.push(text.slice(cursor, at), " x()".padEnd(width, " "));
    cursor = at + width;
    wanted.set(at + 1, h);
  }
  using checked = parseNative(api, parts.join("") + text.slice(cursor));
  const program = firstProject(checked).program;
  const syntax = program.getSyntacticDiagnostics();
  each(requireSourceFile(program, file), (n) => {
    if (!ast.isIdentifier(n) || n.text !== "x") {
      return;
    }
    const h = wanted.get(n.getStart());
    if (
      !h ||
      !(ast.isCallExpression(n.parent) || ast.isNewExpression(n.parent)) ||
      n.parent.expression !== n
    ) {
      return;
    }
    h.groupCall = ast.isNewExpression(n.parent);
    wanted.delete(n.getStart());
  });
  if (!syntax.length && !wanted.size) {
    return [];
  }
  const failed = [...wanted.values()];
  if (!failed.length) {
    const pos = syntax[0].pos + origin;
    failed.push(holes.findLast((h) => h.start <= pos) ?? holes[0]);
  }
  return failed.map((h) => ({
    start: h.start,
    length: 2,
    message:
      "A splice here is not a whole TypeScript expression, statement-list element, type, or binding. Use a computed key for property data.",
  }));
}

function certify(
  api: API,
  goal: Goal,
  body: string,
  start: number,
  children: Region[],
  names: Set<string>,
  observed: Observed,
) {
  const pre = prefix(goal);
  const text = pre + body + (goal === "expr" ? exprSuffix : "");
  using snapshot = parseNative(api, text);
  const program = firstProject(snapshot).program;
  const sf = requireSourceFile(program, file);
  const origin = start - pre.length;
  const at = (pos: number) => Math.max(start, Math.min(start + body.length, origin + pos));
  const diagnostics = program.getSyntacticDiagnostics().map((d) => ({
    start: at(d.pos),
    length: at(d.end) - at(d.pos),
    message: `TS${d.code}: ${d.text}`,
  }));
  if (goal === "expr" && !diagnostics.length) {
    const [decl] = sf.statements;
    const init =
      decl && ast.isVariableStatement(decl) && decl.declarationList.declarations[0]?.initializer;
    if (
      sf.statements.length !== 1 ||
      !init ||
      !ast.isParenthesizedExpression(init) ||
      init.getStart() !== pre.length - 2 ||
      init.end !== text.length - 1
    ) {
      diagnostics.push({
        start,
        length: body.length,
        message: "Expected one complete TypeScript expression.",
      });
    }
  }
  const parsed = diagnostics.length === 0;
  const markerAt = (r: Region) => (r.tag === "quote" ? r.start : r.start + 1);
  const regions = new Map(children.map((r) => [markerAt(r), r]));
  const pending = new Map(regions);
  each(sf, (n) => {
    if (!ast.isIdentifier(n)) {
      return;
    }
    names.add(n.text);
    const r = pending.get(origin + n.getStart());
    if (!r || n.text !== "x") {
      return;
    }
    if (r.tag === "quote") {
      const use = n.parent;
      if (!(ast.isCallExpression(use) || ast.isNewExpression(use)) || use.expression !== n) {
        return;
      }
      // In `class C extends quote {}` the brace belongs to the class, even
      // when parser recovery in an earlier island initially hid that fact.
      if (
        ast.isExpressionWithTypeArguments(use.parent) &&
        ast.isHeritageClause(use.parent.parent)
      ) {
        return;
      }
    } else {
      const category = slotFor(n);
      if (!category) {
        diagnostics.push({
          start: r.start,
          length: 2,
          message:
            "Expected a whole expression, statement, type, or binding slot. Use a computed key for property data.",
        });
      } else {
        r.category = category;
        if (category === "stmt" && ast.isExpressionStatement(n.parent)) {
          const stmt = n.parent;
          const list = statementList(stmt);
          if (list) {
            const prev = list[list.indexOf(stmt) - 1];
            // The previous inserted list terminates its own last statement.
            const previousRegion =
              prev && ast.isExpressionStatement(prev)
                ? regions.get(origin + prev.expression.getStart())
                : undefined;
            const priorHole = previousRegion?.tag === "hole" && previousRegion.category === "stmt";
            r.leadingTerminator =
              !!prev && !priorHole && prev.getLastToken()?.kind !== K.SemicolonToken;
            const last = stmt.getLastToken();
            if (last?.kind === K.SemicolonToken) {
              r.statementSemicolon = origin + last.getStart();
            }
          }
        }
      }
    }
    pending.delete(markerAt(r));
  });
  if (!diagnostics.length) {
    for (const r of pending.values()) {
      diagnostics.push({
        start: r.start,
        length: r.tag === "hole" ? 2 : 5,
        message: "Delimiter is not in a native TypeScript slot.",
      });
    }
  }
  if (!diagnostics.length) {
    const expressions = children.filter(
      (r): r is HoleRegion => r.tag === "hole" && r.category === "expr",
    );
    diagnostics.push(...certifyExpressions(api, text, origin, expressions));
  }
  // A provisional recovery parse is only a lexical hint. Every cut made
  // using an ambiguous slash or ordinary name must agree with the final AST.
  let conflict: number | undefined;
  if (observed.slash.size || observed.ordinary.size) {
    const actual = factsIn(sf, origin);
    for (const [pos, regex] of observed.slash) {
      if (actual.regex.has(pos) !== regex) {
        conflict = pos;
        break;
      }
    }
    for (const pos of observed.ordinary) {
      if (!actual.ordinaryName.has(pos)) {
        conflict = pos;
        break;
      }
    }
  }
  return { diagnostics, conflict, parsed };
}

export function readMacro(source: string) {
  using api = new API();
  const names = new Set<string>();
  // Syntax of an identical childless body is independent of its location.
  // Cache only successful, context-certified native parses within this read.
  const cleanAtoms = { file: new Set<string>(), expr: new Set<string>(), stmt: new Set<string>() };
  // Both grammar readings may share an island. Clone its small root shell on
  // insertion, because a hole's category is assigned by its parent reading.
  const islands = new Map<number, { region: Region; diagnostics: ProjectionDiagnostic[] }>();

  function readIsland(start: number, bodyStart: number, quote: boolean, explicit: boolean) {
    const previous = islands.get(start);
    if (previous) {
      return previous;
    }
    const stage = quote ? "target" : "macro";
    let kind: "expr" | "stmt" = explicit ? "stmt" : "expr";
    let f = frame(kind, stage, bodyStart, start, quote);
    if (quote && !explicit && !f.complete) {
      const list = frame("stmt", stage, bodyStart, start, true);
      // For unfinished editor input retain the expression projection if
      // neither reading can be certified.
      if (list.complete || (!f.parsed && list.parsed)) {
        f = list;
        kind = "stmt";
      }
    }
    const base = { start, end: f.end, bodyStart, bodyEnd: f.bodyEnd, children: f.children };
    const region: Region = quote
      ? {
          ...base,
          tag: "quote",
          kind,
          inertSemicolon: f.inertSemicolon,
          trailingTerminator: f.trailingTerminator,
          holes: f.children.filter((r): r is HoleRegion => r.tag === "hole"),
        }
      : { ...base, tag: "hole", category: "expr" };
    const result = { region, diagnostics: f.diagnostics };
    islands.set(start, result);
    return result;
  }

  function frame(
    goal: Goal,
    stage: Stage,
    start: number,
    opener: number,
    isQuote: boolean,
    repaired = false,
  ): Frame {
    const children: Region[] = [];
    const nested: ProjectionDiagnostic[] = [];
    const observed: Observed = { slash: new Map(), ordinary: new Set() };
    const pre = prefix(goal);
    let facts: LexicalFacts | undefined;
    let factEnd = start;
    let provisional = false;
    function materialize(end: number) {
      const parts: string[] = [];
      let pos = start;
      for (const r of children) {
        parts.push(source.slice(pos, r.start), standIn(r));
        pos = r.end;
      }
      parts.push(source.slice(pos, end));
      return parts.join("");
    }
    function factsAt(pos: number) {
      if (!facts || pos >= factEnd) {
        // A nested expression usually needs a few tokens, not the rest of the
        // file. Hints may use bounded lookahead; certification never does.
        factEnd =
          repaired || goal === "file"
            ? source.length
            : Math.min(source.length, Math.max(pos + 512, start + 2 * (factEnd - start)));
        facts = lexicalFacts(api, pre + materialize(factEnd), start - pre.length);
      }
      provisional ||= !repaired && (children.length > 0 || factEnd < source.length);
      return facts;
    }
    const scanner = ast.createScanner(true, ast.LanguageVariant.Standard, source, start);
    const braces: ("brace" | "template")[] = [];
    let bodyEnd = source.length;
    let end = bodyEnd;
    let closed = goal === "file";
    let lastKind: ast.SyntaxKind = K.EndOfFile;
    let lastStart = start;
    for (;;) {
      let k = scanner.scan();
      if (k === K.EndOfFile) {
        break;
      }
      const tok = scanner.getTokenStart();
      if (k === K.CloseBraceToken) {
        if (braces.at(-1) === "template") {
          braces.pop();
          k = scanner.reScanTemplateToken(false);
        } else if (braces.length) {
          braces.pop();
        } else if (goal !== "file") {
          bodyEnd = tok;
          end = scanner.getTokenEnd();
          closed = true;
          break;
        }
      } else if (k === K.OpenBraceToken) {
        braces.push("brace");
      } else if (k === K.SlashToken || k === K.SlashEqualsToken) {
        const regex = factsAt(tok).regex.has(tok);
        observed.slash.set(tok, regex);
        if (regex) {
          k = scanner.reScanSlashToken();
        }
      }
      if (k === K.TemplateHead || k === K.TemplateMiddle) {
        braces.push("template");
      }

      const quote = k === K.Identifier && scanner.getTokenText() === "quote";
      const hole =
        k === K.TildeToken && stage === "target" && source[scanner.getTokenEnd()] === "{";
      if (quote || hole) {
        const open = scanner.lookAhead(() => {
          let next = scanner.scan();
          let explicit = false;
          // A newline, even inside a comment, belongs to native TS/ASI.
          if (
            quote &&
            next === K.Identifier &&
            !scanner.hasPrecedingLineBreak() &&
            scanner.getTokenText() === "statements"
          ) {
            explicit = true;
            next = scanner.scan();
          }
          return next === K.OpenBraceToken && !scanner.hasPrecedingLineBreak()
            ? { at: scanner.getTokenEnd(), explicit }
            : undefined;
        });
        if (open && quote && factsAt(tok).ordinaryName.has(tok)) {
          observed.ordinary.add(tok);
        } else if (open) {
          const result = readIsland(tok, open.at, quote, open.explicit);
          const r = { ...result.region };
          if (quote && stage === "target") {
            nested.push({
              start: tok,
              length: 5,
              message: "A quote in generated code must be constructed inside a splice.",
            });
          }
          nested.push(...result.diagnostics);
          children.push(r);
          scanner.resetTokenState(r.end);
          if (repaired) {
            facts = undefined;
          }
          k = K.Identifier;
        }
      }
      lastKind = k;
      lastStart = tok;
    }
    const inertSemicolon =
      goal === "expr" && isQuote && lastKind === K.SemicolonToken ? lastStart : undefined;
    let body = materialize(bodyEnd);
    if (inertSemicolon !== undefined) {
      const i = inertSemicolon - start;
      body = body.slice(0, i) + " " + body.slice(i + 1);
    }
    const cacheable = !children.length && !observed.slash.size && !observed.ordinary.size;
    const {
      diagnostics: own,
      conflict,
      parsed,
    } = cacheable && cleanAtoms[goal].has(body)
      ? { diagnostics: [], conflict: undefined, parsed: true }
      : certify(api, goal, body, start, children, names, observed);
    if (!repaired && (conflict !== undefined || (provisional && (!closed || own.length)))) {
      // A bounded/provisional hint was insufficient. Re-establish each native
      // lexical context after replacing its preceding children; do not guess.
      return frame(goal, stage, start, opener, isQuote, true);
    }
    if (conflict !== undefined && !own.length) {
      own.push({
        start: conflict,
        length: 1,
        message: "Could not certify this token's native TypeScript lexical context.",
      });
    }
    if (cacheable && !own.length) {
      cleanAtoms[goal].add(body);
    }
    const diagnostics: ProjectionDiagnostic[] = [];
    if (!closed) {
      diagnostics.push({
        start: opener,
        length: isQuote ? 5 : 2,
        message: `Unclosed ${isQuote ? "quote" : "splice"}; expected '}'.`,
      });
    }
    diagnostics.push(...nested, ...own);
    return {
      children,
      bodyEnd,
      end,
      inertSemicolon,
      trailingTerminator:
        goal === "stmt" &&
        lastKind !== K.SemicolonToken &&
        lastKind !== K.EndOfFile &&
        !children.some((r) => r.start === lastStart && r.tag === "hole" && r.category === "stmt"),
      diagnostics,
      parsed,
      complete: closed && !own.length && !nested.length,
    };
  }

  const { children: roots, diagnostics } = frame("file", "macro", 0, 0, false);
  const quotes: QuoteRegion[] = [];
  function collect(rs: Region[]) {
    for (const r of rs) {
      if (r.tag === "quote") {
        quotes.push(r);
      }
      collect(r.children);
    }
  }
  collect(roots);
  return { roots, quotes, diagnostics, names };
}
