/** A builder may retain data it already read, not a path back into a closed
 * checker snapshot. All live lookups go through one revocable frame. */
import type { Type } from "mprog.ts/meta";
import type { ReflectedField, ReflectedType } from "./compiler-types.ts";

interface Evidence {
  readonly raw: ReflectedType;
  readonly spelling?: string;
}
interface Entry extends Evidence {
  rawFields?: readonly ReflectedField[];
  fields?: Type["fields"];
  members?: Type["members"];
}

// A token can forward evidence to another frame, but only while its own lease
// is live. These readers never close over raw native data.
const owners = new WeakMap<object, () => Evidence>();
export function isTypeWitness(value: unknown): value is Type {
  return typeof value === "object" && value !== null && !!owners.get(value)?.();
}
/** Display strings have no insertion authority. Only native metadata can offer
 * a candidate, and the caller still checks it at the exact emitted range. */
export function typeRecipe(witness: Type, at: string) {
  const recipe = owners.get(witness)?.().raw.reify?.();
  if (!recipe) {
    throw new Error(at + ": cannot reify this type splice here; use an accessible caller type");
  }
  return recipe;
}
export type TypeArguments = ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>;

export function createReflectionFrame(typeArgs?: TypeArguments) {
  let state:
    | {
        readonly args?: TypeArguments;
        readonly byRaw: WeakMap<object, Map<string | undefined, Type>>;
        readonly entries: WeakMap<Type, Entry>;
      }
    | undefined = { args: typeArgs, byRaw: new WeakMap(), entries: new WeakMap() };
  function live() {
    if (!state) {
      throw new Error("Reflected type belongs to an expired macro invocation");
    }
    return state;
  }

  function makeView(): Type {
    const view = Object.create(null) as Type;
    function entry(): Entry {
      const e = live().entries.get(view);
      if (!e) {
        throw new Error("Type witness does not belong to this invocation");
      }
      return e;
    }
    function rawFields() {
      const e = entry();
      e.rawFields ??= e.raw.fields;
      return e.rawFields;
    }
    function field(index: number): Type["fields"][number] {
      // Keep only the index and an expiring lookup; stashing just this
      // descriptor must neither retain the native symbol nor bypass expiry.
      const read = () => rawFields()[index];
      return Object.freeze({
        get name() {
          return read().name;
        },
        get kind() {
          return read().kind;
        },
        get optional() {
          return read().optional;
        },
        get type() {
          return nested(read().type);
        },
      });
    }
    for (const key of ["name", "kind", "value", "finiteRecord"] as const) {
      Object.defineProperty(view, key, { enumerable: true, get: () => entry().raw[key] });
    }
    Object.defineProperties(view, {
      syntax: {
        enumerable: true,
        get() {
          const e = entry();
          return e.spelling ?? e.raw.syntax;
        },
      },
      fields: {
        enumerable: true,
        get() {
          const e = entry();
          e.fields ??= Object.freeze(rawFields().map((_raw, i) => field(i)));
          return e.fields;
        },
      },
      members: {
        enumerable: true,
        get() {
          const e = entry();
          e.members ??= Object.freeze(e.raw.members.map(nested));
          return e.members;
        },
      },
    });
    owners.set(view, entry);
    return Object.freeze(view);
  }
  function own<T>(raw: ReflectedType, spelling?: string): Type<T> {
    const frame = live();
    const cache = frame.byRaw.get(raw) ?? new Map<string | undefined, Type>();
    frame.byRaw.set(raw, cache);
    let view = cache.get(spelling);
    if (!view) {
      view = makeView();
      frame.entries.set(view, { raw, spelling });
      cache.set(spelling, view);
    }
    return view as Type<T>;
  }
  function nested(raw: ReflectedType): Type {
    const existing = live().byRaw.get(raw);
    if (existing?.size === 1) {
      // A cycle can lead back to an explicitly named root. Reuse its sole
      // authentic view without forcing the child's native display string.
      for (const only of existing.values()) {
        return only;
      }
    }
    return own(raw);
  }
  function type<T = unknown>(syntax: string, raw: object): Type<T> {
    if (!raw || typeof raw !== "object" || typeof syntax !== "string" || !syntax.trim()) {
      throw new Error("Expected reflected type metadata and a non-empty type syntax");
    }
    return own(raw as ReflectedType, syntax);
  }
  function adopt<T>(witness: Type<T>): Type<T> {
    const entry = owners.get(witness)?.();
    if (!entry) {
      throw new Error("Expected a live reflected type token");
    }
    return own<T>(entry.raw, entry.spelling);
  }
  function getTypeArg<T = unknown>(name: string): Type<T> {
    const args = live().args;
    let raw: unknown;
    if (args && typeof (args as ReadonlyMap<string, unknown>).get === "function") {
      raw = (args as ReadonlyMap<string, unknown>).get(name);
    } else if (args && Object.hasOwn(args, name)) {
      raw = (args as Readonly<Record<string, unknown>>)[name];
    }
    if (!raw || typeof raw !== "object") {
      throw new Error(`Unknown reflected type argument: ${name}`);
    }
    const inherited = owners.get(raw)?.();
    return inherited ? own(inherited.raw, inherited.spelling) : own(raw as ReflectedType);
  }
  return {
    type,
    adopt,
    getTypeArg,
    close() {
      state = undefined;
    },
  };
}
