/**
 * Runtime for lowered (trusted) macro implementations. A fragment is an opaque
 * tree of text, typed holes and binding identities. Only render() chooses names
 * or emits code. No structural "source" property is treated as a fragment.
 */

import type { Quote as Expression, Identifier, Statements, Type } from "mprog.ts/meta";
import type { CapturedExpression, CaptureOccurrence, RenderedExpression } from "./capture-types.ts";
import type { ReflectedType } from "./compiler-types.ts";

export type { Identifier, Statements, Type };
export type Quote<T = unknown> = Expression<T>;

export type SpliceCategory = "expr" | "stmt" | "type" | "ident";
export type QuoteKind = "expr" | "stmt";

export interface BindingEdit {
  /** UTF-16 range relative to this unmodified chunk. */
  readonly start: number;
  readonly end: number;
  /** Provenance of the declaration, stable across nested quote projections. */
  readonly id: string;
  readonly name: string;
  readonly role: "declare" | "ref" | "shorthand" | "bindShorthand" | "global";
}
export interface QuoteMeta {
  readonly chunks?: readonly (readonly BindingEdit[])[];
  /** Resolved declaration IDs lexically visible at each hole, not just names. */
  readonly visible?: readonly (readonly string[])[];
}

interface Binding {
  hint: string;
  dynamic: boolean;
  fresh: boolean;
}
type Piece =
  string | { bind: Binding; decl: boolean } | { global: string } | { capture: CapturedExpression };
interface Tree {
  kind: QuoteKind;
  parts: Piece[];
  bound: Set<Binding>;
  free: Set<Binding>;
}
const trees = new WeakMap<object, Tree>();
const identifiers = new WeakMap<object, Binding>();
const types = new WeakMap<object, string>();
const object = (value: unknown): value is object => typeof value === "object" && value !== null;
function opaque<T>() {
  return Object.freeze(Object.create(null)) as T;
}
function storeTree(tree: Tree): Quote | Statements {
  const token = opaque<Quote | Statements>();
  trees.set(token, tree);
  return token;
}
/** Compiler-only entry. A lookalike object returned by a builder is not a quote. */
export function captureExpression(capture: CapturedExpression): Quote {
  return storeTree({
    kind: "expr",
    parts: [{ capture }],
    bound: new Set(),
    free: new Set(),
  }) as Quote;
}
function escaped(b: Binding): never {
  throw new Error(`Binding '${b.hint}' escaped its lexical scope`);
}

const keywords = new Set(
  "await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var void while with yield eval arguments".split(
    " ",
  ),
);
function identifier(hint: string, fresh: boolean): Identifier {
  if (
    typeof hint !== "string" ||
    !/^[$_\p{ID_Start}][$\u200C-\u200D\p{ID_Continue}]*$/u.test(hint) ||
    keywords.has(hint)
  ) {
    throw new Error(`Invalid generated identifier: ${JSON.stringify(hint)}`);
  }
  const token = opaque<Identifier>();
  identifiers.set(token, { hint, dynamic: true, fresh });
  return token;
}
function primitive(value: unknown): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value)
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
    case "number":
      if (Object.is(value, -0)) {
        return "(-0)";
      }
      if (Number.isNaN(value)) {
        return "(0/0)";
      }
      if (!Number.isFinite(value)) {
        return value > 0 ? "(1/0)" : "(-1/0)";
      }
      return value < 0 ? `(${value})` : String(value);
    case "bigint":
      return value < 0n ? `(${value}n)` : value + "n";
    case "boolean":
      return String(value);
    case "undefined":
      return "(void 0)";
    default:
      if (value === null) {
        return "null";
      }
  }
  throw new Error(
    "An expression splice expects an expression quote, identifier, or primitive literal",
  );
}

export interface RuntimeOptions {
  readonly typeArgs?: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>;
  readonly reservedNames?: Iterable<string>;
  readonly shadowedGlobals?: Iterable<string>;
}

export function createRuntime(options: RuntimeOptions = {}) {
  const reserved = new Set(options.reservedNames);
  const shadowed = new Set(options.shadowedGlobals);
  const typeCache = new WeakMap<object, Map<string, Type>>();
  // Every invocation gets its own dynamic stack; only the current hole's
  // lexical environment is inherited by the code constructing nested quotes.
  let active: Map<string, Binding> = new Map();
  function type<T = unknown, M extends object = ReflectedType>(
    syntax: string,
    metadata: M,
  ): Type<T> & M {
    if (!object(metadata) || typeof syntax !== "string" || !syntax.trim()) {
      throw new Error("Expected reflected type metadata and a non-empty type syntax");
    }
    const cache = typeCache.get(metadata) ?? new Map<string, Type>();
    typeCache.set(metadata, cache);
    const existing = cache.get(syntax);
    if (existing) {
      return existing as Type<T> & M;
    }
    // Keep structure lazy, including cyclic types. The identity cache is
    // populated *before* any fields/members are traversed.
    const raw = metadata as unknown as ReflectedType;
    const view = Object.create(metadata) as Type<T> & M;
    let fields: ReflectedType["fields"] | undefined;
    let members: ReflectedType["members"] | undefined;
    Object.defineProperties(view, {
      syntax: { value: syntax, enumerable: true },
      fields: {
        enumerable: true,
        get: () =>
          (fields ??= Object.freeze(
            raw.fields.map((f) => Object.freeze({ ...f, type: type(f.type.syntax, f.type) })),
          )),
      },
      members: {
        enumerable: true,
        get: () => (members ??= Object.freeze(raw.members.map((m) => type(m.syntax, m)))),
      },
    });
    types.set(view, syntax);
    cache.set(syntax, view);
    return Object.freeze(view);
  }
  function getTypeArg<T = unknown>(name: string): Type<T> {
    const args = options.typeArgs;
    let raw: unknown;
    if (args) {
      if (typeof (args as ReadonlyMap<string, unknown>).get === "function") {
        raw = (args as ReadonlyMap<string, unknown>).get(name);
      } else if (Object.hasOwn(args, name)) {
        raw = (args as Readonly<Record<string, unknown>>)[name];
      }
    }
    if (!object(raw)) {
      throw new Error(`Unknown reflected type argument: ${name}`);
    }
    if (types.has(raw)) {
      return raw as Type<T>;
    }
    const r = raw as ReflectedType;
    return type<T>(r.syntax, r);
  }
  function quote(
    kind: "expr",
    chunks: readonly string[],
    holes: readonly (() => unknown)[],
    categories?: readonly SpliceCategory[],
    meta?: QuoteMeta,
  ): Quote;
  function quote(
    kind: "stmt",
    chunks: readonly string[],
    holes: readonly (() => unknown)[],
    categories?: readonly SpliceCategory[],
    meta?: QuoteMeta,
  ): Statements;
  function quote(
    kind: QuoteKind,
    chunks: readonly string[],
    holes: readonly (() => unknown)[],
    categories?: readonly SpliceCategory[],
    meta?: QuoteMeta,
  ): Quote | Statements;
  function quote(
    kind: QuoteKind,
    chunks: readonly string[],
    holes: readonly (() => unknown)[],
    categories?: readonly SpliceCategory[],
    meta: QuoteMeta = {},
  ): Quote | Statements {
    if (kind !== "expr" && kind !== "stmt") {
      throw new Error("Invalid quote kind");
    }
    if (
      chunks.length !== holes.length + 1 ||
      (categories && categories.length !== holes.length) ||
      (meta.chunks && meta.chunks.length !== chunks.length) ||
      (meta.visible && meta.visible.length !== holes.length)
    ) {
      throw new Error(
        "Quote chunks, splices, categories or scope metadata have incompatible lengths",
      );
    }
    const parents = active;
    const own = new Map<string, Binding>();
    const bound = new Set<Binding>();
    const refs = new Set<Binding>();
    const parts: Piece[] = [];
    const edits = chunks.map((s, i) => {
      const ordered = [...(meta.chunks?.[i] ?? [])].sort((a, b) => a.start - b.start);
      let last = 0;
      for (const e of ordered) {
        if (
          !Number.isInteger(e.start) ||
          !Number.isInteger(e.end) ||
          e.start < last ||
          e.end <= e.start ||
          e.end > s.length
        ) {
          throw new Error("Invalid or overlapping binding span in quote metadata");
        }
        if (e.role === "declare" || e.role === "bindShorthand") {
          let binding = own.get(e.id);
          if (!binding) {
            binding = { hint: e.name, dynamic: false, fresh: true };
            own.set(e.id, binding);
          }
          bound.add(binding);
        }
        last = e.end;
      }
      return ordered;
    });
    const atom = (b: Binding, decl: boolean) => {
      (decl ? bound : refs).add(b);
      parts.push({ bind: b, decl });
    };
    function append(tree: Tree, visible: Set<Binding>) {
      // Free references never bind by textual coincidence. Each insertion of
      // the *same* piece of syntax gets a new copy of its local declarations.
      for (const b of tree.free) {
        if (!b.dynamic && !visible.has(b)) {
          escaped(b);
        }
      }
      const fresh = new Map<Binding, Binding>();
      for (const b of tree.bound) {
        fresh.set(b, { ...b });
      }
      if (tree.kind === "expr") {
        parts.push("(");
      }
      for (const p of tree.parts) {
        if (typeof p === "string" || "global" in p || "capture" in p) {
          parts.push(p);
        } else {
          atom(fresh.get(p.bind) ?? p.bind, p.decl);
        }
      }
      if (tree.kind === "expr") {
        parts.push(")");
      }
    }
    for (let i = 0; i < chunks.length; i++) {
      const s = chunks[i];
      let pos = 0;
      for (const edit of edits[i]) {
        parts.push(s.slice(pos, edit.start));
        if (edit.role === "global") {
          parts.push({ global: edit.name });
        } else {
          const b = own.get(edit.id) ?? parents.get(edit.id);
          if (!b) {
            throw new Error(`Binding '${edit.name}' escaped its lexical scope`);
          }
          if (edit.role === "shorthand" || edit.role === "bindShorthand") {
            parts.push(s.slice(edit.start, edit.end), ": ");
          }
          atom(b, edit.role === "declare" || edit.role === "bindShorthand");
        }
        pos = edit.end;
      }
      parts.push(s.slice(pos));
      if (i === holes.length) {
        break;
      }
      const env = new Map<string, Binding>();
      for (const id of meta.visible?.[i] ?? []) {
        const b = own.get(id) ?? parents.get(id);
        if (b) {
          env.set(id, b);
        }
      }
      active = env;
      let value: unknown;
      try {
        value = holes[i]();
      } finally {
        active = parents;
      }
      const category = categories?.[i] ?? "expr";
      const visible = new Set(env.values());
      const tt = object(value) ? trees.get(value) : undefined;
      const ident = object(value) ? identifiers.get(value) : undefined;
      switch (category) {
        case "expr":
          if (tt?.kind === "expr") {
            append(tt, visible);
          } else if (ident) {
            atom(ident, false);
          } else {
            parts.push("(", primitive(value), ")");
          }
          break;
        case "stmt": {
          const sequence = Array.isArray(value) ? value : [value];
          for (const v of sequence) {
            const t = object(v) ? trees.get(v) : undefined;
            if (t?.kind !== "stmt") {
              throw new Error(
                "A statement splice expects a statement fragment or a list of statement fragments",
              );
            }
            parts.push("\n");
            append(t, visible);
            parts.push("\n;");
          }
          break;
        }
        case "ident":
          if (!ident) {
            throw new Error(
              "An identifier splice expects Reflect.identifier() or Reflect.freshIdentifier()",
            );
          }
          atom(ident, true);
          break;
        case "type": {
          const source = object(value) ? types.get(value) : undefined;
          if (!source) {
            throw new Error("A type splice expects a reflected type token");
          }
          parts.push("(", source, ")");
          break;
        }
        default:
          throw new Error(`Unsupported splice category: ${category}`);
      }
    }
    return storeTree({ kind, parts, bound, free: new Set([...refs].filter((b) => !bound.has(b))) });
  }
  function renderAnnotated(value: unknown, reservedNames?: Iterable<string>): RenderedExpression {
    const tree = object(value) ? trees.get(value) : undefined;
    if (!tree) {
      throw new Error("Macro result is not an authentic quote");
    }
    for (const b of tree.free) {
      escaped(b);
    }
    const used = new Set([...reserved, ...(reservedNames ?? [])]);
    for (const p of tree.parts) {
      if (typeof p === "string" || "capture" in p) {
        // Over-reserving identifiers from strings/comments is safe and keeps
        // emission independent of the parser. Exact caller names also supplied.
        const source = typeof p === "string" ? p : p.capture.text;
        for (const m of source.matchAll(/[$_\p{ID_Start}][$\u200C-\u200D\p{ID_Continue}]*/gu)) {
          used.add(m[0]);
        }
      } else if ("global" in p) {
        if (shadowed.has(p.global)) {
          throw new Error(`Global '${p.global}' is shadowed at the macro call site`);
        }
        used.add(p.global);
      }
    }
    let n = 0;
    const names = new Map<Binding, string>();
    function nameFor(b: Binding) {
      let name = names.get(b);
      if (name) {
        return name;
      }
      name = b.hint;
      if (b.fresh || used.has(name)) {
        do {
          name = `${b.hint}$macro${++n}`;
        } while (used.has(name));
      }
      used.add(name);
      names.set(b, name);
      return name;
    }
    const occurrences: CaptureOccurrence[] = [];
    let text = tree.kind === "expr" ? "(" : "";
    for (const piece of tree.parts) {
      if (typeof piece === "string") {
        text += piece;
      } else if ("capture" in piece) {
        const start = text.length;
        text += piece.capture.text;
        occurrences.push({ start, end: text.length, capture: piece.capture });
      } else {
        text += "global" in piece ? piece.global : nameFor(piece.bind);
      }
    }
    if (tree.kind === "expr") {
      text += ")";
    }
    return { text, occurrences };
  }
  function render(value: unknown, reservedNames?: Iterable<string>): string {
    return renderAnnotated(value, reservedNames).text;
  }
  return {
    quote,
    render,
    renderAnnotated,
    type,
    getTypeArg,
    identifier: (name: string) => identifier(name, false),
    freshIdentifier: (hint = "tmp") => identifier(hint, true),
    emptyStatements: () => quote("stmt", [""], []),
  };
}
