/** Ask both native checkers about their actual key type. Property enumeration
 * is not keyof: an index domain can accept a literal with no named member. */
import * as ts from "typescript/ast";
import { type Symbol as NativeSymbol, type Project, type Type, TypeFlags } from "typescript/sync";
import { scalarEnvelope } from "./configured-conditional-owners.ts";

// Index only simple spellings in the verified producer file. Parentheses do
// not create a new type; matching an identifier still requires a checker proof.
function spelling(node: ts.TypeNode): string | ts.SyntaxKind | undefined {
  let n = node;
  while (ts.isParenthesizedTypeNode(n)) {
    n = n.type;
  }
  if (ts.isKeywordTypeNode(n) || ts.isLiteralTypeNode(n) || ts.isUnionTypeNode(n)) {
    return n.kind;
  }
  return ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && !n.typeArguments?.length
    ? n.typeName.text
    : undefined;
}

function literalIn(p: Project, t: Type) {
  if (t.isStringLiteralType()) {
    return p.checker.getStringLiteralType(t.value);
  }
  if (t.isNumberLiteralType()) {
    return p.checker.getNumberLiteralType(t.value);
  }
  if (t.isBigIntLiteralType()) {
    return p.checker.getBigIntLiteralType(t.value);
  }
  if (t.isBooleanLiteralType()) {
    return t.value ? p.checker.getTrueType() : p.checker.getFalseType();
  }
}

export function keyMembership(
  author: Project,
  ordinary: Project,
  sourceOf: (file: ts.SourceFile) => ts.SourceFile | undefined,
  requireOwner: (s: NativeSymbol | undefined) => void,
  fail: (reason: string) => never,
) {
  type Evidence = {
    sites: Map<string | ts.SyntaxKind, ts.TypeOperatorNode[]>;
    keys: Map<Type, Type>;
    tried: Map<Type, Set<string | ts.SyntaxKind>>;
  };
  const byFile = new Map<ts.SourceFile, Evidence>();
  let scalars: { author: Type[]; ordinary: Type[] } | undefined;
  function evidence(file: ts.SourceFile) {
    let result = byFile.get(file);
    if (!result) {
      const sites: Evidence["sites"] = new Map();
      function walk(n: ts.Node) {
        if (ts.isTypeOperatorNode(n) && n.operator === ts.SyntaxKind.KeyOfKeyword) {
          const tag = spelling(n.type);
          if (tag !== undefined) {
            const existing = sites.get(tag);
            if (existing) {
              existing.push(n);
            } else {
              sites.set(tag, [n]);
            }
          }
        }
        n.forEachChild(walk);
      }
      walk(file);
      result = { sites, keys: new Map(), tried: new Map() };
      byFile.set(file, result);
    }
    return result;
  }
  function selected(probe: ts.TypeNode, op: ts.TypeOperatorNode, scalar: ts.TypeNode) {
    const [test, receiver, keys] = ordinary.checker.getTypeAtLocation([probe, op.type, op]);
    scalars ??= { author: scalarEnvelope(author), ordinary: scalarEnvelope(ordinary) };
    const expected =
      scalars.author[scalars.ordinary.indexOf(receiver)] ?? literalIn(author, receiver);
    const variants = test.isUnionType() ? test.getTypes() : [test];
    const file = sourceOf(op.getSourceFile());
    if (
      !expected ||
      !file ||
      variants.length > 32 ||
      !variants.every((t) => t.isStringLiteralType() || t.isNumberLiteralType())
    ) {
      return false;
    }

    const found = evidence(file);
    let original = found.keys.get(expected);
    if (!original) {
      // A spelling narrows candidate sites; it is never the proof. Only the
      // exact canonical operand in the producer's own checker certifies a
      // native keyof witness. An emitter-synthesized spelling may have none.
      const tried = found.tried.get(expected) ?? new Set();
      found.tried.set(expected, tried);
      for (const tag of [scalar.kind, spelling(op.type)]) {
        if (tag === undefined || tried.has(tag)) {
          continue;
        }
        tried.add(tag);
        const nodes = found.sites.get(tag) ?? [];
        const origin = nodes.find((n) => author.checker.getTypeAtLocation(n.type) === expected);
        if (origin) {
          original = author.checker.getTypeAtLocation(origin);
          found.keys.set(expected, original);
          break;
        }
      }
    }
    if (!original) {
      return false;
    }
    for (const t of variants) {
      const other = t.isStringLiteralType()
        ? author.checker.getStringLiteralType(t.value)
        : author.checker.getNumberLiteralType(t.value);
      if (
        author.checker.isTypeAssignableTo(other, original) !==
        ordinary.checker.isTypeAssignableTo(t, keys)
      ) {
        fail(`the native keyof owner changed membership of ${JSON.stringify(t.value)}`);
      }
    }
    return true;
  }
  const seen = new Set<Type>();
  let all = false;
  function envelope() {
    if (!all) {
      all = true;
      for (const t of scalarEnvelope(ordinary)) {
        requireOwner(t.getApparentType().getSymbol());
      }
    }
  }
  function retain(node: ts.TypeNode) {
    const work = [ordinary.checker.getTypeAtLocation(node)];
    let visited = 0;
    for (let t = work.pop(); !all && t; t = work.pop()) {
      if (seen.has(t)) {
        continue;
      }
      seen.add(t);
      if (++visited > 32) {
        envelope();
        return;
      }
      // An enum union can also carry primitive flags. Keep each actual
      // constituent's apparent supplier; widening E.Text first can yield E.
      if (t.isUnionType() || t.isIntersectionType()) {
        const parts = t.getTypes();
        if (parts.length > 32) {
          envelope();
          return;
        }
        work.push(...parts);
      } else if (t.flags & TypeFlags.Primitive) {
        requireOwner(t.getApparentType().getSymbol());
      } else if (t.flags & TypeFlags.InstantiableNonPrimitive) {
        const bound = t.isTypeParameter() ? t.getConstraint() : undefined;
        if (bound && bound.flags & TypeFlags.Primitive) {
          work.push(bound);
        } else {
          envelope();
        }
      }
    }
    // Object key sets keep their normal declaration-owner checks; do not
    // project all of an object's property *values* to prove its keys.
  }
  return { selected, retain };
}
