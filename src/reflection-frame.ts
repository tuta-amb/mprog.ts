/** A builder may persist module state, never the underlying checker snapshot.
 * Plain data already read from a witness needs no lease. Every token read or
 * type splice still goes through the frame that witnessed it.
 */
import type { Type } from "mprog.ts/meta";
import type { ReflectedType } from "./compiler-types.ts";

const authentic = new WeakSet<object>();
export function isTypeWitness(value: unknown): value is Type {
  return typeof value === "object" && value !== null && authentic.has(value);
}
export type TypeArguments = ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>;

interface Entry {
  readonly raw: ReflectedType;
  fields?: Type["fields"];
  members?: Type["members"];
}

export function createReflectionFrame(typeArgs?: TypeArguments) {
  // Drop every path from surviving tokens to native data in one operation.
  let state:
    | {
        readonly args?: TypeArguments;
        readonly byRaw: WeakMap<object, Map<string, Type>>;
        readonly entries: WeakMap<Type, Entry>;
      }
    | undefined = { args: typeArgs, byRaw: new WeakMap(), entries: new WeakMap() };
  function live() {
    if (!state) {
      throw new Error("Reflected type belongs to an expired macro invocation");
    }
    return state;
  }
  function makeView(syntax: string): Type {
    const view = Object.create(null) as Type;
    function entry(): Entry {
      const e = live().entries.get(view);
      if (!e) {
        throw new Error("Type witness does not belong to this invocation");
      }
      return e;
    }
    for (const key of ["name", "kind", "value", "finiteRecord"] as const) {
      Object.defineProperty(view, key, { enumerable: true, get: () => entry().raw[key] });
    }
    Object.defineProperties(view, {
      syntax: {
        enumerable: true,
        get: () => {
          live();
          return syntax;
        },
      },
      fields: {
        enumerable: true,
        get() {
          const e = entry();
          e.fields ??= Object.freeze(
            e.raw.fields.map((f) => Object.freeze({ ...f, type: type(f.type.syntax, f.type) })),
          );
          return e.fields;
        },
      },
      members: {
        enumerable: true,
        get() {
          const e = entry();
          e.members ??= Object.freeze(e.raw.members.map((member) => type(member.syntax, member)));
          return e.members;
        },
      },
    });
    authentic.add(view);
    return Object.freeze(view);
  }
  function type<T = unknown>(syntax: string, raw: object): Type<T> {
    if (!raw || typeof raw !== "object" || typeof syntax !== "string" || !syntax.trim()) {
      throw new Error("Expected reflected type metadata and a non-empty type syntax");
    }
    const frame = live();
    const bySpelling = frame.byRaw.get(raw) ?? new Map<string, Type>();
    frame.byRaw.set(raw, bySpelling);
    let view = bySpelling.get(syntax);
    if (!view) {
      view = makeView(syntax);
      bySpelling.set(syntax, view);
      frame.entries.set(view, { raw: raw as ReflectedType });
    }
    return view as Type<T>;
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
    if (isTypeWitness(raw)) {
      // An enclosing invocation may forward a still-live witness.
      void raw.syntax;
      return raw as Type<T>;
    }
    return type<T>((raw as ReflectedType).syntax, raw);
  }
  return {
    type,
    getTypeArg,
    close() {
      state = undefined;
    },
  };
}
