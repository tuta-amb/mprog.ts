/** A definition's unqualified native global must still denote the global in
 * the same TS namespace when its quote is rendered at an application site. */
import type * as ast from "typescript/ast";
import { type Checker, SymbolFlags } from "typescript/sync";

const meanings = {
  value: SymbolFlags.Value,
  type: SymbolFlags.Type,
  namespace: SymbolFlags.Namespace,
} as const;
export type GlobalMeaning = keyof typeof meanings;
export type PreservesGlobal = (name: string, meaning: GlobalMeaning) => boolean;

export function preservesGlobalAt(checker: Checker, site: ast.Node): PreservesGlobal {
  return (name, meaning) => {
    const flags = meanings[meaning];
    const required = checker.resolveName(name, flags);
    return !!required && checker.resolveName(name, flags, site)?.id === required.id;
  };
}
