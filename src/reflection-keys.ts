import { getCombinedModifierFlags } from "typescript/ast";
import {
  type Checker,
  CheckFlags,
  ModifierFlags,
  type Symbol as NativeSymbol,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  type Type,
  TypeFlags,
} from "typescript/sync";
import type { ReflectedField } from "./compiler-types.ts";

/** A printed symbol name is not necessarily a key one can address by string.
 * Round-trip through the checker: a literal "__@key" passes while a unique
 * symbol does not, even if an actual string key resembles its display. */
export function fieldName(c: Checker, object: Type, property: NativeSymbol): string | undefined {
  if (
    c.getPropertyOfType(object, property.name)?.id !== property.id ||
    property.checkFlags & (CheckFlags.ContainsPrivate | CheckFlags.ContainsProtected)
  ) {
    return undefined;
  }
  for (const handle of property.declarations) {
    const decl = handle.resolve();
    if (!decl || getCombinedModifierFlags(decl) & ModifierFlags.NonPublicAccessibilityModifier) {
      return undefined;
    }
  }
  return property.name;
}

function dataProperty(property: NativeSymbol): boolean {
  return (
    !!(property.flags & SymbolFlags.Property) &&
    !(property.flags & (SymbolFlags.Method | SymbolFlags.Accessor)) &&
    !(property.checkFlags & CheckFlags.SyntheticMethod) &&
    !property.declarations.some((d) => {
      const decl = d.resolve();
      return !decl || !!(getCombinedModifierFlags(decl) & ModifierFlags.Accessor);
    })
  );
}

/** Check free variables, not the meaning of a mapped type. Native TS owns all
 * substitution, conditional selection, template expansion and property merging.
 * An unknown form, recursion or a foreign type parameter cannot certify closure. */
function closedOverKey(output: Type, key: Type): boolean {
  const binder = key.getSymbol()?.id;
  const checked = new Map<number, boolean>();
  function closed(t: Type): boolean {
    if (t.isTypeParameter()) {
      return t.id === key.id || (binder !== undefined && t.getSymbol()?.id === binder);
    }
    if (t.isLiteralType() || t.flags & (TypeFlags.String | TypeFlags.Number | TypeFlags.Never)) {
      return true;
    }
    const known = checked.get(t.id);
    if (known !== undefined) {
      return known;
    }
    if (checked.size >= 128) {
      return false;
    }
    checked.set(t.id, false);
    let result = false;
    if (t.isUnionType() || t.isTemplateLiteralType()) {
      result = t.getTypes().every(closed);
    } else if (t.isStringMappingType()) {
      result = closed(t.getTarget());
    } else if (t.isConditionalType()) {
      result =
        closed(t.getCheckType()) &&
        closed(t.getExtendsType()) &&
        closed(t.getTrueType()) &&
        closed(t.getFalseType());
    }
    checked.set(t.id, result);
    return result;
  }
  return closed(output);
}

function literalKeys(t: Type | undefined): Set<string> | undefined {
  if (!t) {
    return undefined;
  }
  const keys = new Set<string>();
  for (const part of t.isUnionType() ? t.getTypes() : [t]) {
    if (!part.isStringLiteralType() && !part.isNumberLiteralType()) {
      return undefined;
    }
    keys.add(String(part.value));
  }
  return keys;
}

/** Shared descriptor names must be one-to-one with public data properties.
 * A mapped property's declarations can be empty. Compare its instantiated
 * native key domain instead of requiring a particular declaration syntax. */
export function finiteRecord(
  c: Checker,
  t: Type,
  properties: () => readonly NativeSymbol[],
  fields: () => readonly ReflectedField[],
): boolean {
  if (
    !t.isObjectType() ||
    t.objectFlags & ObjectFlags.Class ||
    (t.isTypeReference() && t.getTarget().objectFlags & ObjectFlags.Class) ||
    c.getIndexInfosOfType(t).length ||
    c.getSignaturesOfType(t, SignatureKind.Construct).length
  ) {
    return false;
  }
  const props = properties();
  if (
    !props.length ||
    !props.every((p) => dataProperty(p) && c.getRootSymbols(p).every(dataProperty))
  ) {
    return false;
  }
  const names = fields().map((f) => f.name);
  if (!names.every((name) => name !== undefined)) {
    return false;
  }
  if (!t.isMappedType()) {
    return true;
  }
  let domain = literalKeys(t.getConstraintType());
  if (!domain) {
    return false;
  }
  const remap = t.getNameType();
  if (remap) {
    if (!closedOverKey(remap, t.getTypeParameter())) {
      return false;
    }
    // The enumerated keys are a lower bound; the checker's *output* bound
    // must be the same finite literal set. A closed input alone is not proof.
    domain = literalKeys(remap) ?? literalKeys(c.getBaseConstraintOfType(remap));
  }
  return !!domain && domain.size === names.length && names.every((name) => domain.has(name));
}
