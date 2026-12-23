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

export function literalKeys(t: Type | undefined): Set<string> | undefined {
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
  outputKeys?: () => ReadonlySet<string> | undefined,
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
  // The input keys of a remap can differ from its native output. Unresolved
  // keyof is not a finite set, even when every visible property has a name.
  const domain = t.getNameType() ? outputKeys?.() : literalKeys(t.getConstraintType());
  return !!domain && domain.size === names.length && names.every((name) => domain.has(name));
}
