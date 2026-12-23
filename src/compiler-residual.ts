import { posix } from "node:path";
import * as ast from "typescript/ast";
import { type Checker, SymbolFlags } from "typescript/sync";
import type { RenderedExpression, ResidualCallee } from "./capture-types.ts";

interface LinkedCallee extends ResidualCallee {
  readonly alias: string;
}

/** Link only the definition-checked holes returned by the fragment renderer.
 * An appended ordinary marked import routes these through the same native
 * checker, demand planner and erasure as handwritten applications. Its
 * position cannot disturb the original callee, captures or proof ranges. */
export function linkResiduals(
  file: string,
  expression: RenderedExpression,
  offset: number,
  hasDefinition: (name: string) => boolean,
  reserved: ReadonlySet<string>,
) {
  if (!expression.callees?.length) {
    return;
  }
  const names = new Set(reserved);
  const sites: LinkedCallee[] = [];
  const imports: string[] = [];
  for (const { target, at, start, end } of expression.callees) {
    const alias = expression.text.slice(start, end);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= end ||
      end > expression.text.length ||
      !/^\$mprog\$ref[1-9][0-9]*$/u.test(alias) ||
      names.has(alias) ||
      !hasDefinition(target.file)
    ) {
      throw new Error(`${at}: invalid or colliding generated macro reference`);
    }
    names.add(alias);
    const path = posix.relative(posix.dirname(file), target.file);
    const specifier = JSON.stringify(path.startsWith("../") ? path : `./${path}`);
    imports.push(
      `import { ${JSON.stringify(target.name)} as ${alias} } from ${specifier} with { type: "macro" };`,
    );
    sites.push({ alias, target, at, start: offset + start, end: offset + end });
  }
  return {
    file,
    text: `\n${imports.join("\n")}\n`,
    verify(
      checker: Checker,
      source: ast.SourceFile,
      shim: (file: string) => ast.SourceFile | undefined,
    ) {
      for (const { start, end, alias, target, at } of sites) {
        const id = ast.getTokenAtPosition(source, start);
        const call = id.parent;
        const selected =
          ast.isIdentifier(id) &&
          id.getStart() === start &&
          id.end === end &&
          id.text === alias &&
          ast.isCallExpression(call) &&
          call.expression === id
            ? checker.getResolvedSignature(call)?.declaration?.resolve()
            : undefined;
        // A local callback can have exactly the shim's callable type. Its
        // selected signature alone does not make its *value* a marked import.
        const symbol = checker.getSymbolAtLocation(id);
        const imported =
          symbol &&
          symbol.flags & SymbolFlags.Alias &&
          symbol.declarations.some((d) => d.kind === ast.SyntaxKind.ImportSpecifier)
            ? checker.getAliasedSymbol(symbol)
            : undefined;
        if (
          !selected ||
          !ast.isFunctionDeclaration(selected) ||
          selected.name?.text !== target.name ||
          !imported ||
          checker.getSymbolAtLocation(selected.name)?.id !== imported.id ||
          selected.getSourceFile() !== shim(target.file)
        ) {
          throw new Error(
            `${at}: generated macro reference did not bind to its original declaration`,
          );
        }
      }
    },
  };
}
