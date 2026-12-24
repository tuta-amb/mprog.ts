/** A declared enum and the native wrapper of one of its values are different
 * owners. Widening a member first returns the former and loses the latter. */
import {
  type Checker,
  type Symbol as NativeSymbol,
  SymbolFlags,
  type Type,
  TypeFlags,
} from "typescript/sync";

const enumLimit = 32;

// Widening a selected subset of enum members can introduce other members
// with different primitive operations. Ordinary non-enum unions retain their
// existing native widening/projection behavior.
export function scalarOperands(t: Type): readonly Type[] | undefined {
  if (t.flags & TypeFlags.Primitive) {
    return [t];
  }
  if (t.isUnionType()) {
    const members = t.getTypes();
    if (
      members.length <= enumLimit &&
      members.some((m) => m.flags & TypeFlags.EnumLike) &&
      members.every((m) => m.flags & TypeFlags.Primitive)
    ) {
      return members;
    }
  }
}

export function ordinaryScalarOwner(checker: Checker, t: Type) {
  return checker.getApparentType(checker.getBaseTypeOfLiteralType(t)).getSymbol();
}

export function observeScalar(
  checker: Checker,
  t: Type,
  nominal: (s: NativeSymbol | undefined) => void,
  observe: (arm: Type, wrapper: NativeSymbol | undefined) => void,
  envelope: () => void,
) {
  if (!(t.flags & TypeFlags.EnumLike)) {
    observe(t, ordinaryScalarOwner(checker, t));
    return;
  }
  const base = checker.getBaseTypeOfLiteralType(t).getSymbol() ?? t.getSymbol();
  // A one-member enum's declared type is the member itself.
  const owner = base && (base.flags & SymbolFlags.EnumMember ? base.getParent() : base);
  if (!owner || !(owner.flags & SymbolFlags.Enum)) {
    throw new Error("standalone declaration proof: missing native declaration owner of an enum");
  }
  nominal(owner);
  const arms = t.isUnionType() ? t.getTypes() : [t];
  if (arms.length > enumLimit) {
    envelope();
    return;
  }
  for (const arm of arms) {
    const apparent = checker.getApparentType(arm);
    const wrapper = apparent.getSymbol();
    nominal(arm.getSymbol());
    if (!wrapper || apparent.flags & TypeFlags.EnumLike) {
      envelope();
      return;
    }
    observe(arm, wrapper);
  }
}
