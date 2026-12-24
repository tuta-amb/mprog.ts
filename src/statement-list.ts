import * as ast from "typescript/ast";

/** The parser, not a newline or preceding token, decides whether a statement is
 * an independent statement-list element. Single-statement bodies aren't lists. */
export function statementList(stmt: ast.Statement) {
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

/** A replacement beginning with "(" may attach to the preceding statement.
 * Follow the original native left edge, including receiver/call chains. Never
 * insert an empty statement in front of a lone if, loop, or label body. */
export function needsStatementSeparator(expression: ast.Expression): boolean {
  const start = expression.getStart();
  for (let n: ast.Node | undefined = expression; n && n.getStart() === start; n = n.parent) {
    if (ast.isExpressionStatement(n)) {
      const peers = statementList(n);
      const previous = peers?.[peers.indexOf(n) - 1];
      return !!previous && previous.getLastToken()?.kind !== ast.SyntaxKind.SemicolonToken;
    }
  }
  return false;
}
