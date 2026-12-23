import { SourceMap } from "node:module";
import { dirname, resolve } from "node:path";
import * as ast from "typescript/ast";
import type { API, Checker, Program } from "typescript/sync";

/** Ask TypeScript which private declarations its consumers can see. A
 * published `typeof` may depend on an unexported value through any number of
 * named types or merged namespaces. Native declaration maps, not name lookup
 * or a second declaration-graph walker, join those bindings to the checker. */
export function publishedValues(
  source: ast.SourceFile,
  checker: Checker,
  exported: ReadonlySet<number>,
  declarations: () => Program,
  api: API,
): ReadonlySet<number> | undefined {
  if (!exported.size) {
    return exported;
  }
  const symbols = new Set(exported);
  const program = declarations();
  const output = program.getDeclarationEmit([source.fileName]).outputFiles;
  for (const [file, result] of output) {
    const encoded = [...output].find(([name]) => name === `${file}.map`)?.[1];
    if (!/\.d\.[cm]?ts$/u.test(file) || !encoded) {
      continue;
    }
    const map = new SourceMap(JSON.parse(encoded.text));
    using lease = api.createSourceFile(file, result.text);
    const emitted = lease.sourceFile;
    const authoredDefault = source.statements.find(ast.isExportAssignment);
    const projectedDefault = emitted.statements.find(ast.isExportAssignment);
    const temporary =
      authoredDefault &&
      !ast.isIdentifier(authoredDefault.expression) &&
      projectedDefault &&
      ast.isIdentifier(projectedDefault.expression)
        ? projectedDefault.expression.text
        : undefined;
    let valid = true;
    function visit(n: ast.Node) {
      if (
        ast.isIdentifier(n) &&
        (ast.isVariableDeclaration(n.parent) || ast.isBindingElement(n.parent)) &&
        n.parent.name === n
      ) {
        const at = emitted.getLineAndCharacterOfPosition(n.getStart());
        const edge = map.findEntry(at.line, at.character);
        // The emitter can invent a temporary for `export default expr`. Its
        // name has no exact mapped segment; the actual ExportAssignment is
        // observed separately by native symbol. Never borrow a nearby name.
        if (
          !("originalSource" in edge) ||
          edge.generatedLine !== at.line ||
          edge.generatedColumn !== at.character
        ) {
          if (n.text !== temporary) {
            valid = false;
          }
          return;
        }
        const origin = program.getSourceFile(
          resolve(dirname(file), map.payload.sourceRoot ?? "", edge.originalSource),
        );
        if (origin?.path !== source.path) {
          valid = false;
          return;
        }
        const position = source.getPositionOfLineAndCharacter(
          edge.originalLine,
          edge.originalColumn,
        );
        const id = ast.getTokenAtPosition(source, position);
        if (
          !ast.isIdentifier(id) ||
          id.getStart() !== position ||
          id.text !== n.text ||
          !(ast.isVariableDeclaration(id.parent) || ast.isBindingElement(id.parent)) ||
          id.parent.name !== id
        ) {
          valid = false;
          return;
        }
        const symbol = checker.getSymbolAtLocation(id);
        if (!symbol) {
          valid = false;
          return;
        }
        symbols.add(symbol.id);
      }
      n.forEachChild(visit);
    }
    visit(emitted);
    return valid ? symbols : undefined;
  }
}
