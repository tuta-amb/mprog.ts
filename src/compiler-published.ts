import { SourceMap } from "node:module";
import { dirname, resolve } from "node:path";
import * as ast from "typescript/ast";
import type { API, Program } from "typescript/sync";

/** The name of a real declaration, not a property read or an arbitrary use. */
export function namedTypeSite(n: ast.Node): n is ast.DeclarationName {
  return ast.isDeclarationName(n) && "name" in n.parent && n.parent.name === n;
}

/** Ask TypeScript which declarations and inputs its consumers can see.
 * A published type may depend on a private local, or expose one through a
 * parameter, protected field or implicit constructor property. The emitter,
 * not source visibility flags or an independent declaration graph, decides. */
export function publishedTypes(
  source: ast.SourceFile,
  exported: ReadonlySet<number>,
  declarations: () => Program,
  api: API,
): ReadonlySet<ast.DeclarationName> | undefined {
  const names = new Set<ast.DeclarationName>();
  if (!exported.size) {
    return names;
  }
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
    function original(name: ast.DeclarationName): ast.DeclarationName | undefined {
      const at = emitted.getLineAndCharacterOfPosition(name.getStart());
      const edge = map.findEntry(at.line, at.character);
      if (
        !("originalSource" in edge) ||
        edge.generatedLine !== at.line ||
        edge.generatedColumn !== at.character
      ) {
        return;
      }
      const origin = program.getSourceFile(
        resolve(dirname(file), map.payload.sourceRoot ?? "", edge.originalSource),
      );
      if (origin?.path !== source.path) {
        return;
      }
      const pos = source.getPositionOfLineAndCharacter(edge.originalLine, edge.originalColumn);
      // A computed name or binding pattern begins at its opening token, not
      // at the inner identifier. Only climb nodes starting at that exact edge.
      for (
        let n: ast.Node | undefined = ast.getTokenAtPosition(source, pos);
        n && n.getStart() === pos;
        n = n.parent
      ) {
        if (namedTypeSite(n) && (n.kind === name.kind || n.getText() === name.getText())) {
          return n;
        }
      }
    }
    let valid = true;
    function visit(n: ast.Node, withinType: boolean) {
      // Private class state without an emitted type is not a consumer fact.
      // A literal constant can be emitted as an initializer instead of : T.
      if (namedTypeSite(n)) {
        const decl = n.parent;
        if (
          ast.isVariableDeclaration(decl) ||
          ("type" in decl && decl.type) ||
          ("initializer" in decl && decl.initializer)
        ) {
          const target = original(n);
          if (target) {
            names.add(target);
          } else if (
            !withinType &&
            !(ast.isIdentifier(n) && ast.isVariableDeclaration(decl) && n.text === temporary)
          ) {
            // Anonymous type serialization can synthesize unanchored labels
            // inside a mapped public type. Its enclosing declaration owns the
            // native type. A public declaration itself may not borrow a label.
            valid = false;
          }
        }
      }
      const nested = withinType || ast.isTypeNode(n);
      n.forEachChild((child) => visit(child, nested));
    }
    visit(emitted, false);
    return valid ? names : undefined;
  }
}
