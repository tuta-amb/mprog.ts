/** A closed named export can attest its actual native reduced literal result,
 * without using type text or a Type identity from another checker. */
import * as ts from "typescript/ast";
import { type Project, SymbolFlags, type Type, TypeFlags } from "typescript/sync";
import { requireSourceFile } from "./native-project.ts";

function conditionalBody(alias: ts.TypeAliasDeclaration) {
  let n = alias.type;
  while (ts.isParenthesizedTypeNode(n)) {
    n = n.type;
  }
  return ts.isConditionalTypeNode(n) ? n : undefined;
}

function directExport(p: Project, file: ts.SourceFile, name: string) {
  const module = p.checker.getSymbolAtLocation(file);
  const symbol = module && p.checker.getMemberInModuleExports(module, name);
  if (
    !symbol ||
    !(symbol.flags & SymbolFlags.TypeAlias) ||
    symbol.flags & SymbolFlags.Alias ||
    symbol.declarations.length !== 1
  ) {
    return;
  }
  const alias = symbol.declarations[0].resolve();
  if (
    !alias ||
    !ts.isTypeAliasDeclaration(alias) ||
    alias.parent !== file ||
    alias.name.text !== name ||
    !(ts.getCombinedModifierFlags(alias) & ts.ModifierFlags.Export) ||
    alias.typeParameters?.length ||
    p.checker.getSymbolAtLocation(alias.name) !== symbol
  ) {
    return;
  }
  const conditional = conditionalBody(alias);
  if (!conditional) {
    return;
  }
  const type = p.checker.getDeclaredTypeOfSymbol(symbol);
  if (type !== p.checker.getTypeAtLocation(alias.type)) {
    return;
  }
  return { alias, conditional, type };
}

// Only native canonical literal types qualify, not enum literals, fresh
// inferred types, unions, named nominal values or non-finite number payloads.
function literal(p: Project, type: Type): string | number | bigint | boolean | undefined {
  if (
    type.flags === TypeFlags.StringLiteral &&
    type.isStringLiteralType() &&
    type === p.checker.getStringLiteralType(type.value)
  ) {
    return type.value;
  }
  if (
    type.flags === TypeFlags.NumberLiteral &&
    type.isNumberLiteralType() &&
    Number.isFinite(type.value) &&
    type === p.checker.getNumberLiteralType(type.value)
  ) {
    return type.value;
  }
  if (
    type.flags === TypeFlags.BigIntLiteral &&
    type.isBigIntLiteralType() &&
    type === p.checker.getBigIntLiteralType(type.value)
  ) {
    return type.value;
  }
  if (type.flags === TypeFlags.BooleanLiteral) {
    if (type === p.checker.getTrueType()) {
      return true;
    }
    if (type === p.checker.getFalseType()) {
      return false;
    }
  }
}

export function closedConditionalResults(
  author: Project,
  ordinary: Project,
  roots: readonly string[],
  sourceOf: (file: ts.SourceFile) => ts.SourceFile | undefined,
  fail: (reason: string) => never,
) {
  const published = new Set(roots.map((name) => requireSourceFile(ordinary.program, name)));
  return (alias: ts.TypeAliasDeclaration) => {
    const file = alias.getSourceFile();
    if (
      !published.has(file) ||
      alias.parent !== file ||
      alias.typeParameters?.length ||
      !conditionalBody(alias) ||
      !(ts.getCombinedModifierFlags(alias) & ts.ModifierFlags.Export)
    ) {
      return;
    }
    const source = sourceOf(file);
    if (!source || source.isDeclarationFile) {
      return;
    }
    const after = directExport(ordinary, file, alias.name.text);
    const before = directExport(author, source, alias.name.text);
    if (!after || after.alias !== alias || !before) {
      return;
    }
    const original = literal(author, before.type);
    const reduced = literal(ordinary, after.type);
    if (original === undefined || reduced === undefined) {
      return;
    }
    if (original !== reduced) {
      fail(
        `${source.fileName}: the native closed conditional ${alias.name.text} reduces to different literals under the producer and consumer declaration owners`,
      );
    }
    // An equal reduced result discharges just this conditional's implicit
    // comparison demand. Its branch references and actual result owner
    // continue through the normal public-declaration proof.
    return after.conditional;
  };
}
