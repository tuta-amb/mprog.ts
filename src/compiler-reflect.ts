import * as ast from "typescript/ast";
import {
  type Checker,
  TypeFlags as F,
  isIntersectionType,
  isLiteralType,
  isObjectType,
  isTypeReference,
  isUnionType,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  type Type,
  TypeFormatFlags,
} from "typescript/sync";
import type { ReflectedField, ReflectedKind, ReflectedType } from "./compiler-types.ts";

function classify(c: Checker, t: Type): ReflectedKind {
  if (t.id === c.getBooleanType().id) {
    return "boolean";
  }
  if (isLiteralType(t)) {
    return "literal";
  }
  if (isUnionType(t)) {
    return "union";
  }
  if (isIntersectionType(t)) {
    return "intersection";
  }
  const primitives: readonly (readonly [F, ReflectedKind])[] = [
    [F.String, "string"],
    [F.Number, "number"],
    [F.Boolean, "boolean"],
    [F.BigInt, "bigint"],
    [F.ESSymbol, "symbol"],
    [F.Null, "null"],
    [F.Undefined, "undefined"],
    [F.Void, "void"],
    [F.Never, "never"],
    [F.Any, "any"],
    [F.Unknown, "unknown"],
  ];
  for (const [flag, kind] of primitives) {
    if (t.flags & flag) {
      return kind;
    }
  }
  if (c.isTupleType(t)) {
    return "tuple";
  }
  if (c.isArrayType(t)) {
    return "array";
  }
  if (c.getSignaturesOfType(t, SignatureKind.Call).length) {
    return "function";
  }
  return t.flags & F.Object ? "object" : "other";
}
/** Construct only the portion of a potentially cyclic TypeScript type graph the macro reads. */
export function reflect(c: Checker, root: Type, site: ast.Node, spelling?: string): ReflectedType {
  const cache = new Map<number, ReflectedType>();
  function view(t: Type, syntax?: string): ReflectedType {
    const seen = cache.get(t.id);
    if (seen) {
      return seen;
    }
    const kind = classify(c, t);
    let fields: readonly ReflectedField[] | undefined;
    let members: readonly ReflectedType[] | undefined;
    const name = c.typeToString(t, site, TypeFormatFlags.NoTruncation);
    const r: ReflectedType = Object.freeze({
      name,
      syntax: syntax ?? name,
      kind,
      value: isLiteralType(t) ? t.value : undefined,
      get finiteRecord(): boolean {
        if (
          kind !== "object" ||
          !isObjectType(t) ||
          t.objectFlags & ObjectFlags.Class ||
          c.getSignaturesOfType(t, SignatureKind.Construct).length ||
          c.getIndexInfosOfType(t).length
        ) {
          return false;
        }
        const properties = c.getPropertiesOfType(t);
        return (
          !!properties.length &&
          properties.every(
            (p) =>
              p.declarations.length > 0 &&
              p.declarations.every((handle) => {
                const decl = handle.resolve();
                return (
                  !!decl &&
                  (ast.isPropertySignatureDeclaration(decl) || ast.isPropertyAssignment(decl)) &&
                  !ast.isComputedPropertyName(decl.name)
                );
              }),
          )
        );
      },
      get fields(): readonly ReflectedField[] {
        if (fields) {
          return fields;
        }
        if (!["object", "intersection", "union", "function"].includes(kind)) {
          fields = Object.freeze([]);
          return fields;
        }
        fields = Object.freeze(
          c.getPropertiesOfType(t).map((p) => {
            const v = c.getTypeOfPropertyOfType(t, p.name);
            if (!v) {
              throw new Error("Unable to reflect property " + p.name);
            }
            const type = view(v);
            return Object.freeze({
              name: p.name,
              kind: type.kind,
              type,
              optional: !!(p.flags & SymbolFlags.Optional),
            });
          }),
        );
        return fields;
      },
      get members(): readonly ReflectedType[] {
        if (members) {
          return members;
        }
        let parts: readonly Type[] = [];
        if (isUnionType(t) || isIntersectionType(t)) {
          parts = t.getTypes();
        } else if (isTypeReference(t) && ["array", "tuple"].includes(kind)) {
          parts = c.getTypeArguments(t);
        }
        members = Object.freeze(parts.map((v) => view(v)));
        return members;
      },
    });
    cache.set(t.id, r);
    return r;
  }
  return view(root, spelling);
}
