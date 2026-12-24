/** Provenance for a comparison, not another conditional-type evaluator. */
import type * as ts from "typescript/ast";
import {
  type Symbol as NativeSymbol,
  ObjectFlags,
  type Project,
  SymbolFlags,
  type Type,
  TypeFlags,
} from "typescript/sync";
import { observeScalar, ordinaryScalarOwner, scalarOperands } from "./configured-scalar-owners.ts";

export function scalarEnvelope(p: Project) {
  return [
    p.checker.getStringType(),
    p.checker.getNumberType(),
    p.checker.getBooleanType(),
    p.checker.getBigIntType(),
    p.checker.getESSymbolType(),
  ];
}
// Beyond a finite local projection, require matching scalar suppliers rather
// than spending unbounded work expanding a user-generated type.
const projectionLimit = 32;
const parts = (t: Type) => (t.isUnionType() || t.isIntersectionType() ? t.getTypes() : [t]);

export function conditionalOwners(
  author: Project,
  consumer: Project,
  requireOwner: (s: NativeSymbol | undefined) => void,
  retain: (before: NativeSymbol, after: NativeSymbol, scope: string) => void,
  fail: (reason: string) => never,
) {
  let all = false;
  function remaining() {
    if (!all) {
      all = true;
      for (const t of scalarEnvelope(consumer)) {
        requireOwner(ordinaryScalarOwner(consumer.checker, t));
      }
    }
  }

  const scalar = (t: Type, observe: (arm: Type, wrapper: NativeSymbol | undefined) => void) =>
    observeScalar(consumer.checker, t, requireOwner, observe, remaining);

  // Compound operands may pass their native type arguments into a deeper
  // relation. These slots also occur in declared heritage, even when the
  // concrete receiver has no arguments of its own. Never enumerate a
  // recursively growing object's properties or substitute a generic ourselves.
  const projected = new Set<Type>();
  function payload(root: Type) {
    const pending = [root];
    let steps = 0;
    for (let t = pending.pop(); t && !all; t = pending.pop()) {
      if (projected.has(t)) {
        continue;
      }
      if (++steps > projectionLimit) {
        remaining();
        return;
      }
      projected.add(t);
      let inner: readonly Type[] = [];
      if (t.isTypeReference()) {
        const args = consumer.checker.getTypeArguments(t);
        if (args.length > projectionLimit) {
          remaining();
          return;
        }
        for (const arg of args) {
          const values = scalarOperands(arg);
          if (values) {
            for (const t of values) {
              scalar(t, (_, wrapper) => requireOwner(wrapper));
            }
          } else {
            remaining();
            return;
          }
        }
        // Native instantiated reference handles need not return base types.
        // Their target retains the actual declared bases. An unresolved
        // forwarded argument there takes the conservative envelope above.
        inner = t.getTarget().getBaseTypes() ?? [];
      } else if (t.isIntersectionType() || t.isUnionType()) {
        inner = t.getTypes();
      } else if (
        t.isMappedType() ||
        t.flags & TypeFlags.InstantiableNonPrimitive ||
        (t.isObjectType() && t.objectFlags & ObjectFlags.Instantiated)
      ) {
        remaining();
        return;
      }
      // Plain authored declarations keep their named dependencies in the normal walk.
      if (inner.length + pending.length > projectionLimit) {
        remaining();
        return;
      }
      pending.push(...inner);
    }
  }
  type Shape = { names: readonly string[] | undefined; shallow: boolean };
  const shapes = new Map<Type, Shape>();
  function shape(t: Type) {
    let view = shapes.get(t);
    if (!view) {
      const props = t.getProperties();
      const named =
        props.length <= projectionLimit &&
        !t.getIndexInfos().length &&
        !t.getCallSignatures().length &&
        !t.getConstructSignatures().length &&
        props.every((s) => t.getProperty(s.name) === s);
      view = {
        names: named ? props.map((s) => s.name) : undefined,
        shallow:
          named &&
          consumer.checker.getTypeOfSymbol(props).every((v) => v.flags & TypeFlags.Primitive),
      };
      shapes.set(t, view);
    }
    return view;
  }

  const previous = new Map<NativeSymbol, { source: Type; members: Set<string> }>();
  function selected(t: Type, views: readonly Shape[], opaque: boolean) {
    scalar(t, (arm, wrapper) => selectedMember(arm, wrapper, views, opaque));
  }
  function selectedMember(
    t: Type,
    wrapper: NativeSymbol | undefined,
    views: readonly Shape[],
    opaque: boolean,
  ) {
    if (!wrapper) {
      return;
    }
    if (opaque || views.some((s) => !s.names)) {
      requireOwner(wrapper);
      return;
    }
    let before = previous.get(wrapper);
    if (!before) {
      const original = author.checker.resolveName(wrapper.name, SymbolFlags.Type);
      if (!original || consumer.checker.resolveName(wrapper.name, SymbolFlags.Type) !== wrapper) {
        fail(`missing native boxed owner of ${wrapper.name}`);
      }
      before = { source: author.checker.getDeclaredTypeOfSymbol(original), members: new Set() };
      previous.set(wrapper, before);
    }
    for (const view of views) {
      for (const name of view.names ?? []) {
        if (before.members.has(name)) {
          continue;
        }
        before.members.add(name);
        const a = before.source.getProperty(name);
        const b = t.getProperty(name);
        if (a && b) {
          // An instantiated or mapped member can keep the same declaration
          // while its inherited type argument changes. Retain the receiver's
          // real heritage instead of treating an empty/synthetic owner as proof.
          if (
            (a.flags | b.flags) & SymbolFlags.Transient ||
            !a.declarations.length ||
            !b.declarations.length
          ) {
            requireOwner(wrapper);
          }
          retain(a, b, wrapper.name);
        } else if (a || b) {
          fail(`the native owner of ${wrapper.name}.${name} changed`);
        }
      }
    }
  }
  return (n: ts.ConditionalTypeNode) => {
    const [check, constraint] = consumer.checker.getTypeAtLocation([n.checkType, n.extendsType]);
    const targets = parts(constraint);
    const opaque = targets.some((t) => t.flags & TypeFlags.InstantiableNonPrimitive);
    const views = targets
      .filter((t) => t.isObjectType())
      .map(shape)
      .filter((s) => s.names?.length !== 0);
    if (!opaque && !views.length) {
      return;
    }
    for (const t of check.flags & TypeFlags.EnumLike ? [check] : parts(check)) {
      if (t.flags & TypeFlags.Primitive) {
        selected(t, views, opaque);
      } else if (t.isTypeParameter()) {
        const bound = t.getConstraint();
        const bounds = bound && scalarOperands(bound);
        if (bounds) {
          for (const t of bounds) {
            selected(t, views, opaque);
          }
        } else if (opaque || views.some((s) => !s.shallow)) {
          remaining();
        } else {
          for (const primitive of scalarEnvelope(consumer)) {
            selected(primitive, views, false);
          }
        }
      } else {
        payload(t);
      }
    }
  };
}
