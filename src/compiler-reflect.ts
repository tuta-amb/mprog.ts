import * as ast from "typescript/ast";
import {
  type Checker,
  TypeFlags as F,
  isIntersectionType,
  isLiteralType,
  isTypeReference,
  isUnionType,
  type Symbol as NativeSymbol,
  SignatureKind,
  SymbolFlags,
  type Type,
  TypeFormatFlags,
} from "typescript/sync";
import type { ReflectedField, ReflectedKind, ReflectedType } from "./compiler-types.ts";
import { fieldName, finiteRecord } from "./reflection-keys.ts";
import {
  applicationRecipe,
  closedRecipe,
  namedRecipe,
  projectionRecipe,
  type ReflectionSite,
  type TypeRecipe,
} from "./type-recipe.ts";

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
    [F.ESSymbol | F.UniqueESSymbol, "symbol"],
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
export function reflect(
  c: Checker,
  root: Type,
  site: ast.Node,
  spelling?: string,
  application?: ReflectionSite,
): ReflectedType {
  interface Facts {
    name?: string;
    kind?: ReflectedKind;
    symbols?: readonly NativeSymbol[];
  }
  interface Access {
    readonly id: number;
    readonly view: ReflectedType;
    readonly parent?: Access;
  }
  const facts = new Map<number, Facts>();
  function view(
    t: Type,
    parent: Access | undefined,
    recipe: () => TypeRecipe | undefined,
  ): ReflectedType {
    // Descriptors and member arrays memoize each access. Only a back edge
    // on this path can reuse a witness. Siblings with the same native ID
    // share inspection data, never a recipe or a remap proof.
    for (let step = parent; step; step = step.parent) {
      if (step.id === t.id) {
        return step.view;
      }
    }
    const data: Facts = facts.get(t.id) ?? {};
    facts.set(t.id, data);
    let finite: boolean | undefined;
    let fields: readonly ReflectedField[] | undefined;
    let members: readonly ReflectedType[] | undefined;

    function properties() {
      data.symbols ??= c.getPropertiesOfType(t);
      return data.symbols;
    }
    function descriptor(p: NativeSymbol): ReflectedField {
      let key: string | null | undefined = null;
      let child: ReflectedType | undefined;
      return Object.freeze({
        get name() {
          if (key === null) {
            key = fieldName(c, t, p);
          }
          return key;
        },
        get type() {
          // This exact symbol carries native substitutions and symbol keys.
          if (!child) {
            const type = c.getTypeOfSymbol(p);
            child = view(type, access, () => {
              const name = this.name;
              const projection =
                name === undefined
                  ? undefined
                  : projectionRecipe(recipe(), name, JSON.stringify(name));
              return projection ?? namedRecipe(c, type, site, application, recipe, p, "field");
            });
          }
          return child;
        },
        get kind() {
          return this.type.kind;
        },
        optional: !!(p.flags & SymbolFlags.Optional),
      });
    }
    const r: ReflectedType = Object.freeze({
      reify: recipe,
      get name() {
        data.name ??= c.typeToString(t, site, TypeFormatFlags.NoTruncation);
        return data.name;
      },
      get syntax() {
        return parent ? this.name : (spelling ?? this.name);
      },
      get kind() {
        data.kind ??= classify(c, t);
        return data.kind;
      },
      get value() {
        return t.isLiteralType() ? t.value : undefined;
      },
      get finiteRecord() {
        finite ??=
          this.kind === "object" &&
          finiteRecord(
            c,
            t,
            properties,
            () => this.fields,
            () => {
              const candidate = recipe();
              return candidate && application?.keys(candidate);
            },
          );
        return finite;
      },
      get fields(): readonly ReflectedField[] {
        fields ??= Object.freeze(
          ["object", "intersection", "union", "function"].includes(this.kind)
            ? properties().map(descriptor)
            : [],
        );
        return fields;
      },
      get members(): readonly ReflectedType[] {
        if (!members) {
          let parts: readonly Type[] = [];
          if (isUnionType(t) || isIntersectionType(t)) {
            parts = t.getTypes();
          } else if (isTypeReference(t) && ["array", "tuple"].includes(this.kind)) {
            parts = c.getTypeArguments(t);
          }
          members = Object.freeze(
            parts.map((v, i) =>
              view(v, access, () => {
                if (isTypeReference(t) && (c.isTupleType(t) || c.isArrayType(t))) {
                  return (
                    projectionRecipe(recipe(), i, c.isTupleType(t) ? String(i) : "number") ??
                    closedRecipe(c, v)
                  );
                }
                return namedRecipe(
                  c,
                  v,
                  site,
                  application,
                  recipe,
                  v.getAliasSymbol() ?? v.getSymbol(),
                  "member",
                );
              }),
            ),
          );
        }
        return members;
      },
    });
    const access: Access = { id: t.id, view: r, parent };
    return r;
  }
  return view(root, undefined, () =>
    application && ast.isCallExpression(site)
      ? applicationRecipe(c, root, site, application)
      : closedRecipe(c, root),
  );
}
