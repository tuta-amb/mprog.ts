/** Implicit references cannot be alpha-renamed. Record only the ones that
 * leave their owner's template, then resolve the actual owner at each native
 * hole before releasing the checker. At runtime an ID names a fresh instance
 * of that definition, not every evaluation of a template with the same text.
 */
import * as ts from "typescript/ast";
import type { Checker } from "typescript/sync";
import { lexicalPrivateMember, receiverOwner } from "./lexical-owner.ts";
import type { Projection } from "./projection.ts";
import type { SourceMap } from "./staging.ts";

interface Owner {
  readonly id: string;
  readonly label: string;
  readonly role: string;
}
export interface QuoteOwners {
  readonly declarations: readonly Owner[];
  readonly requires: readonly Owner[];
  readonly sites: readonly {
    readonly visible: readonly string[];
    readonly barriers: readonly string[];
    readonly at: string;
  }[];
}

export function generatedOwners(
  filename: string,
  source: string,
  file: ts.SourceFile,
  checker: Checker,
  map: SourceMap,
  projection: Projection,
) {
  const quotes = [...projection.quotes].sort((a, b) => a.end - a.start - (b.end - b.start));
  const quoteAt = (pos: number) => quotes.find((q) => q.bodyStart <= pos && pos < q.bodyEnd);
  const declared = new Map<number, Map<string, Owner>>();
  const required = new Map<number, Map<string, Owner>>();
  // Roles are value receiver, polymorphic this type, or a native private name.
  const roles = new Set<string>(["value", "type"]);
  function identify(role: string, declaration: ts.Node | undefined, context: ts.Node) {
    if (!declaration || declaration.getSourceFile() !== file) {
      return;
    }
    const origin =
      map.fromGenerated(declaration.getStart()) ?? map.fromGenerated(declaration.end - 1);
    if (!origin || origin.stage === 0) {
      return;
    }
    let side = "";
    if (role === "value" && ts.isClassLikeDeclaration(declaration)) {
      // Instance initializers and static initializers belong to different
      // receivers even though their nearest receiver declaration is one class.
      for (let child = context; child.parent && !ts.isSourceFile(child); child = child.parent) {
        if (child.parent === declaration) {
          side =
            ts.isClassStaticBlockDeclaration(child) ||
            child.getModifiers()?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
              ? ":static"
              : ":instance";
          break;
        }
      }
    }
    return { start: origin.start, id: JSON.stringify([filename, role, origin.start, side]) };
  }
  function record(start: number, role: string, declaration: ts.Node | undefined, context: ts.Node) {
    const stamp = identify(role, declaration, context);
    if (!stamp) {
      return;
    }
    roles.add(role);
    const target = quoteAt(stamp.start);
    const use = quoteAt(start);
    if (!target || !use || target === use) {
      return; // Whole functions/classes carry their owners without extra evidence.
    }
    const label = role.startsWith("#") ? `private brand '${role}'` : `${role} receiver`;
    const owner = { id: stamp.id, role, label };
    for (const [table, quote] of [
      [declared, target],
      [required, use],
    ] as const) {
      const entries = table.get(quote.start) ?? new Map<string, Owner>();
      entries.set(owner.id, owner);
      table.set(quote.start, entries);
    }
  }
  function finish() {
    const result = new Map<number, QuoteOwners>();
    const lines = ts.computeLineStarts(source);
    for (const quote of quotes) {
      const sites = quote.holes.map((hole) => {
        const pos = projection.holeSites.get(hole.start);
        if (pos === undefined) {
          throw new Error("Missing native projection site for a generated splice");
        }
        const context = ts.getTokenAtPosition(file, pos);
        const visible: string[] = [];
        const barriers: string[] = [];
        for (const role of roles) {
          const owner =
            role === "value" || role === "type"
              ? receiverOwner(context, role)
              : lexicalPrivateMember(checker, role, context)?.declarations[0]?.resolve();
          const stamp = identify(role, owner, context);
          if (stamp) {
            visible.push(stamp.id);
            if (quoteAt(stamp.start) === quote) {
              // This owner is physically in this fragment. A surrounding
              // insertion cannot make an implicit reference pass through it.
              barriers.push(role);
            }
          }
        }
        const line = lines.findLastIndex((offset) => offset <= hole.start);
        return { visible, barriers, at: `${filename}:${line + 1}:${hole.start - lines[line] + 1}` };
      });
      if (!sites.length && !declared.has(quote.start) && !required.has(quote.start)) {
        continue;
      }
      result.set(quote.start, {
        declarations: [...(declared.get(quote.start)?.values() ?? [])],
        requires: [...(required.get(quote.start)?.values() ?? [])],
        sites,
      });
    }
    return result;
  }
  return { record, finish };
}
