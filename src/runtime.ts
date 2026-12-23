/**
 * Runtime for lowered (trusted) macro implementations. A fragment is an opaque
 * tree of text, typed holes and binding identities. Only render() chooses names
 * or emits code. No structural "source" property is treated as a fragment.
 */

import type { Quote as Expression, Identifier, Statements, Type } from "mprog.ts/meta";
import type {
  CapturedExpression,
  CaptureOccurrence,
  RenderedExpression,
  ResidualCallee,
  RuntimeOccurrence,
} from "./capture-types.ts";
import type { RuntimeReference } from "./configured-runtime.ts";
import type { QuoteOwners } from "./generated-owners.ts";
import type { GlobalMeaning, PreservesGlobal } from "./global-binding.ts";
import {
  createReflectionFrame,
  isTypeWitness,
  type TypeArguments,
  typeRecipe,
} from "./reflection-frame.ts";
import type { TypeOccurrence, TypeRecipe } from "./type-recipe.ts";

export type { Identifier, Statements, Type };
export type Quote<T = unknown> = Expression<T>;

export type SpliceCategory = "expr" | "stmt" | "type" | "ident";
export type QuoteKind = "expr" | "stmt";

/** A native value dependency follows the surviving fragment, not the builder.
 * Unsupported loader transports are diagnosed only if their syntax survives. */
export type RuntimeBinding = { readonly ref: RuntimeReference } | { readonly failure: string };
export interface BindingEdit {
  /** UTF-16 range relative to this unmodified chunk. */
  readonly start: number;
  readonly end: number;
  /** Provenance of the declaration, stable across nested quote projections. */
  readonly id: string;
  readonly name: string;
  readonly meaning?: GlobalMeaning;
  /** TS parameter properties are simultaneously local bindings and observable keys. */
  readonly fixedKey?: boolean;
  readonly role: "declare" | "ref" | "global" | "macro" | "runtime";
  readonly runtime?: RuntimeBinding;
  readonly callee?: ResidualCallee;
  /** A shorthand key belongs to this syntax occurrence, not to its symbol. */
  readonly key?: "object" | "binding";
  /** Only a native catch parameter may share its printed name with this var. */
  readonly catchVar?: string;
}
export interface QuoteMeta {
  readonly owners?: QuoteOwners;
  readonly trailingTerminator?: boolean;
  readonly leadingTerminators?: readonly boolean[];
  readonly chunks?: readonly (readonly BindingEdit[])[];
  /** Resolved declaration IDs lexically visible at each hole, not just names. */
  readonly visible?: readonly (readonly string[])[];
}

interface Binding {
  hint: string;
  dynamic: boolean;
  fresh: boolean;
  fixedKey?: boolean;
  id?: string;
  owner?: string;
  spelling?: Binding;
}
function printed(b: Binding) {
  return b.spelling ?? b;
}
type Piece =
  | string
  | { bind: Binding; decl: boolean }
  | { global: string; meaning: GlobalMeaning }
  | { capture: CapturedExpression }
  | { callee: ResidualCallee }
  | { runtime: RuntimeBinding }
  | { type: Type; at: string };
interface Tree {
  kind: QuoteKind;
  parts: Piece[];
  bound: Set<Binding>;
  free: Set<Binding>;
}
const trees = new WeakMap<object, Tree>();
const identifiers = new WeakMap<object, Binding>();
const object = (value: unknown): value is object => typeof value === "object" && value !== null;
function opaque<T>() {
  return Object.freeze(Object.create(null)) as T;
}
function storeTree(tree: Tree): Quote | Statements {
  const token = opaque<Quote | Statements>();
  trees.set(token, tree);
  return token;
}
/** Only opaque expression tokens are valid builder-to-builder syntax inputs. */
export function isExpressionQuote(value: unknown): value is Quote {
  return object(value) && trees.get(value)?.kind === "expr";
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
function escaped(b: Binding, at = ""): never {
  throw new Error(`${at}Binding '${b.hint}' escaped its lexical scope`);
}

// The compiler passes this immutable lexical frame through the generated
// splice parameter. An authored JS closure then captures it by ordinary
// lexical scope, even when a later evaluation calls that same closure.
interface Scope {
  readonly bindings: ReadonlyMap<string, Binding>;
  readonly parent?: Scope;
}
function bindingIn(scope: Scope | undefined, id: string, instance?: Binding) {
  for (let frame = scope; frame; frame = frame.parent) {
    const binding = frame.bindings.get(id);
    if (binding && (!instance || binding === instance)) {
      return binding;
    }
  }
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
      return value < 0n ? `(${value}n)` : `${value}n`;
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
  readonly typeArgs?: TypeArguments;
  readonly reservedNames?: Iterable<string>;
  readonly shadowedGlobals?: Iterable<string>;
  readonly preservesGlobal?: PreservesGlobal;
}

export function createRuntime(options: RuntimeOptions = {}) {
  const reserved = new Set(options.reservedNames);
  const shadowed = new Set(options.shadowedGlobals);
  let preservesGlobal = options.preservesGlobal;
  const reflection = createReflectionFrame(options.typeArgs);
  function quote(
    kind: "expr",
    chunks: readonly string[],
    holes: readonly ((scope: Scope) => unknown)[],
    categories?: readonly SpliceCategory[],
    meta?: QuoteMeta,
    parents?: Scope,
  ): Quote;
  function quote(
    kind: "stmt",
    chunks: readonly string[],
    holes: readonly ((scope: Scope) => unknown)[],
    categories?: readonly SpliceCategory[],
    meta?: QuoteMeta,
    parents?: Scope,
  ): Statements;
  function quote(
    kind: QuoteKind,
    chunks: readonly string[],
    holes: readonly ((scope: Scope) => unknown)[],
    categories?: readonly SpliceCategory[],
    meta?: QuoteMeta,
    parents?: Scope,
  ): Quote | Statements;
  function quote(
    kind: QuoteKind,
    chunks: readonly string[],
    holes: readonly ((scope: Scope) => unknown)[],
    categories?: readonly SpliceCategory[],
    meta: QuoteMeta = {},
    parents?: Scope,
  ): Quote | Statements {
    if (kind !== "expr" && kind !== "stmt") {
      throw new Error("Invalid quote kind");
    }
    if (
      chunks.length !== holes.length + 1 ||
      (categories && categories.length !== holes.length) ||
      (meta.chunks && meta.chunks.length !== chunks.length) ||
      (meta.leadingTerminators && meta.leadingTerminators.length !== holes.length) ||
      (meta.visible && meta.visible.length !== holes.length)
    ) {
      throw new Error(
        "Quote chunks, splices, categories or scope metadata have incompatible lengths",
      );
    }
    const own = new Map<string, Binding>();
    const bound = new Set<Binding>();
    const refs = new Set<Binding>();
    const parts: Piece[] = [];
    for (const decl of meta.owners?.declarations ?? []) {
      const stamp = {
        hint: decl.label,
        dynamic: false,
        fresh: false,
        id: decl.id,
        owner: decl.role,
      };
      own.set(decl.id, stamp);
      bound.add(stamp);
    }
    for (const use of meta.owners?.requires ?? []) {
      const stamp = bindingIn(parents, use.id);
      if (!stamp) {
        throw new Error(`Generated syntax has no enclosing owner for its ${use.label}`);
      }
      refs.add(stamp);
    }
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
        if (e.role === "declare") {
          let binding = own.get(e.id);
          if (!binding) {
            binding = { hint: e.name, dynamic: false, fresh: true, fixedKey: e.fixedKey, id: e.id };
            own.set(e.id, binding);
          }
          bound.add(binding);
        }
        last = e.end;
      }
      return ordered;
    });
    // Both declarations stay distinct. Original JS syntax handles the
    // hoisted var and the catch-local write when their *spelling* is shared.
    for (const chunk of edits) {
      for (const e of chunk) {
        if (!e.catchVar) {
          continue;
        }
        const caught = own.get(e.id);
        const variable = own.get(e.catchVar);
        if (!caught || !variable) {
          throw new Error(
            "A catch parameter and its var must be emitted from the same generated scope",
          );
        }
        caught.spelling = variable;
      }
    }
    const atom = (b: Binding, decl: boolean) => {
      (decl ? bound : refs).add(b);
      parts.push({ bind: b, decl });
    };
    function spliceIdentifier(b: Binding, declares: boolean) {
      // Match the native projection: a hole is one complete token. Horizontal
      // trivia cannot trigger ASI or change an adjacent member/call operator.
      parts.push(" ");
      atom(b, declares);
      parts.push(" ");
    }
    function append(tree: Tree, visible: Set<Binding>, site?: QuoteOwners["sites"][number]) {
      // Free references never bind by textual coincidence. Each insertion of
      // the *same* piece of syntax gets a new copy of its local declarations.
      const at = site ? `${site.at}: ` : "";
      for (const b of tree.free) {
        if (!b.dynamic && !visible.has(b)) {
          // Missing here is not the same as impossible: a plain helper like
          // quote { ~{v} + 1 } must pass open syntax on to its real use.
          const closesHere =
            bound.has(b) || (b.id && own.has(b.id) && !bindingIn(parents, b.id, b));
          const name = printed(b);
          const masksName = [...visible].some((v) => {
            const other = printed(v);
            return (
              bound.has(v) &&
              (name === other || (name.fixedKey && other.fixedKey && name.hint === other.hint))
            );
          });
          if (closesHere || masksName || (b.owner && site?.barriers.includes(b.owner))) {
            if (b.owner) {
              throw new Error(`${at}Splice would change the owner of its ${b.hint}`);
            }
            if (b.fixedKey) {
              throw new Error(
                `${at}Generated parameter property '${b.hint}' would escape or be captured by a different binding at this splice`,
              );
            }
            escaped(b, at);
          }
        }
        if (b.owner) {
          // Implicit references produce no identifier piece but must retain
          // their provenance through every enclosing fragment until closed.
          refs.add(b);
        }
      }
      const fresh = new Map<Binding, Binding>();
      for (const b of tree.bound) {
        fresh.set(b, { ...b });
      }
      for (const [old, copy] of fresh) {
        if (old.spelling) {
          copy.spelling = fresh.get(old.spelling) ?? old.spelling;
        }
      }
      if (tree.kind === "expr") {
        parts.push("(");
      }
      for (const p of tree.parts) {
        if (
          typeof p !== "string" &&
          "global" in p &&
          p.meaning === "value" &&
          [...visible].some(
            (b) => bound.has(b) && printed(b).fixedKey && printed(b).hint === p.global,
          )
        ) {
          throw new Error(
            `Global '${p.global}' would bind to a generated parameter property at this splice`,
          );
        }
        if (typeof p === "string" || !("bind" in p)) {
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
        if (edit.role === "macro" && edit.callee) {
          parts.push({ callee: edit.callee });
        } else if (edit.role === "runtime" && edit.runtime) {
          if (edit.key === "object") {
            const key = edit.name === "__proto__" ? '["__proto__"]' : s.slice(edit.start, edit.end);
            parts.push(key, ": ");
          }
          parts.push({ runtime: edit.runtime });
        } else if (edit.role === "global") {
          parts.push({ global: edit.name, meaning: edit.meaning ?? "value" });
        } else {
          const b = own.get(edit.id) ?? bindingIn(parents, edit.id);
          if (!b) {
            throw new Error(`Binding '${edit.name}' escaped its lexical scope`);
          }
          if (edit.key) {
            // Colon-form __proto__ is a prototype setter in an object literal;
            // shorthand is always an own data property, even for this key.
            const key =
              edit.key === "object" && edit.name === "__proto__"
                ? '["__proto__"]'
                : s.slice(edit.start, edit.end);
            parts.push(key, ": ");
          }
          atom(b, edit.role === "declare");
        }
        pos = edit.end;
      }
      parts.push(s.slice(pos));
      if (i === holes.length) {
        break;
      }
      const env = new Map<string, Binding>();
      const site = meta.owners?.sites[i];
      const visibleIds = meta.visible?.[i] ?? [];
      for (const id of site ? [...visibleIds, ...site.visible] : visibleIds) {
        const b = own.get(id) ?? bindingIn(parents, id);
        if (b) {
          env.set(id, b);
        }
      }
      const value = holes[i]({ bindings: env, parent: parents });
      const category = categories?.[i] ?? "expr";
      const visible = new Set(env.values());
      const tt = object(value) ? trees.get(value) : undefined;
      const ident = object(value) ? identifiers.get(value) : undefined;
      switch (category) {
        case "expr":
          if (tt?.kind === "expr") {
            append(tt, visible, site);
          } else if (ident) {
            spliceIdentifier(ident, false);
          } else {
            parts.push("(", primitive(value), ")");
          }
          break;
        case "stmt": {
          if (meta.leadingTerminators?.[i]) {
            parts.push("\n;\n");
          }
          if (tt?.kind === "expr") {
            append(tt, visible, site);
            parts.push("\n;\n");
            break;
          }
          const sequence = Array.isArray(value) ? value : [value];
          for (const v of sequence) {
            const t = object(v) ? trees.get(v) : undefined;
            if (t?.kind !== "stmt") {
              throw new Error(
                "A statement splice expects a statement fragment or a list of statement fragments",
              );
            }
            parts.push("\n");
            append(t, visible, site);
            parts.push("\n");
          }
          break;
        }
        case "ident":
          if (!ident) {
            throw new Error(
              "An identifier splice expects a token from freshIdentifier() in mprog.ts/meta",
            );
          }
          spliceIdentifier(ident, true);
          break;
        case "type": {
          if (!isTypeWitness(value)) {
            throw new Error("A type splice expects a reflected type token");
          }
          parts.push("(", { type: value, at: site?.at ?? "type hole" }, ")");
          break;
        }
        default:
          throw new Error(`Unsupported splice category: ${category}`);
      }
    }
    if (kind === "stmt" && (meta.trailingTerminator ?? chunks.some((s) => s.trim()))) {
      parts.push("\n;");
    }
    return storeTree({ kind, parts, bound, free: new Set([...refs].filter((b) => !bound.has(b))) });
  }
  // A child exports only its genuine result, never its frame or a saved
  // alias to the original type-hole-bearing quote. Keep lexical stamps and
  // original hole locations unchanged while transferring live type evidence.
  function promote(value: unknown): Quote {
    const tree = object(value) ? trees.get(value) : undefined;
    if (tree?.kind !== "expr") {
      throw new Error("A macro builder must return an authentic expression quote");
    }
    if (!tree.parts.some((p) => typeof p !== "string" && "type" in p)) {
      return value as Quote;
    }
    const parts = tree.parts.map((p) =>
      typeof p !== "string" && "type" in p ? { ...p, type: reflection.adopt(p.type) } : p,
    );
    return storeTree({ ...tree, parts }) as Quote;
  }
  function renderAnnotated(value: unknown, reservedNames?: Iterable<string>): RenderedExpression {
    const tree = object(value) ? trees.get(value) : undefined;
    if (!tree) {
      throw new Error("Macro result is not an authentic quote");
    }
    for (const b of tree.free) {
      escaped(b);
    }
    const recipes = new Map<Type, TypeRecipe>();
    function recipe(p: { type: Type; at: string }): TypeRecipe {
      let result = recipes.get(p.type);
      if (!result) {
        result = typeRecipe(p.type, p.at);
        recipes.set(p.type, result);
      }
      return result;
    }
    const used = new Set([...reserved, ...(reservedNames ?? [])]);
    for (const p of tree.parts) {
      if (typeof p === "string" || "capture" in p || "type" in p) {
        // Over-reserving identifiers from strings/comments is safe and keeps
        // emission independent of the parser. Exact caller names also supplied.
        let source: string;
        if (typeof p === "string") {
          source = p;
        } else {
          source = "type" in p ? recipe(p).text : p.capture.text;
        }
        for (const m of source.matchAll(/[$_\p{ID_Start}][$\u200C-\u200D\p{ID_Continue}]*/gu)) {
          used.add(m[0]);
        }
      } else if ("bind" in p && p.bind.fixedKey) {
        used.add(p.bind.hint);
      } else if ("global" in p) {
        if (!(preservesGlobal?.(p.global, p.meaning) ?? !shadowed.has(p.global))) {
          throw new Error(`Global '${p.global}' is shadowed at the macro call site`);
        }
        used.add(p.global);
      }
    }
    let n = 0;
    const names = new Map<Binding, string>();
    function nameFor(binding: Binding) {
      const b = printed(binding);
      if (b.fixedKey) {
        return b.hint;
      }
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
    const types: TypeOccurrence[] = [];
    const callees: ResidualCallee[] = [];
    let residualIndex = 0;
    const runtimeImports: RuntimeOccurrence[] = [];
    let runtimeIndex = 0;

    let text = tree.kind === "expr" ? "(" : "";
    for (const piece of tree.parts) {
      if (typeof piece === "string") {
        text += piece;
      } else if ("callee" in piece) {
        let alias: string;
        do {
          alias = `$mprog$ref${++residualIndex}`;
        } while (used.has(alias));
        used.add(alias);
        const start = text.length;
        text += alias;
        callees.push({ ...piece.callee, start, end: text.length });
      } else if ("runtime" in piece) {
        if ("failure" in piece.runtime) {
          throw new Error(piece.runtime.failure);
        }
        let alias: string;
        do {
          alias = `$mprog$runtime${++runtimeIndex}`;
        } while (used.has(alias));
        used.add(alias);
        const start = text.length;
        text += alias;
        runtimeImports.push({ start, end: text.length, ref: piece.runtime.ref });
      } else if ("capture" in piece) {
        const start = text.length;
        text += piece.capture.text;
        occurrences.push({ start, end: text.length, capture: piece.capture });
      } else if ("type" in piece) {
        const { text: insertion, origin, copy } = recipe(piece);
        const start = text.length;
        text += insertion;
        types.push({ start, end: text.length, at: piece.at, origin, authored: !!copy });
        if (copy) {
          const begin = start + copy.offset;
          occurrences.push({
            start: begin,
            end: begin + copy.capture.text.length,
            capture: copy.capture,
            typeHole: piece.at,
          });
        }
      } else {
        text += "global" in piece ? piece.global : nameFor(piece.bind);
      }
    }
    if (tree.kind === "expr") {
      text += ")";
    }
    return {
      text,
      occurrences,
      types,
      ...(callees.length ? { callees } : {}),
      ...(runtimeImports.length ? { runtimeImports } : {}),
    };
  }
  function render(value: unknown, reservedNames?: Iterable<string>): string {
    return renderAnnotated(value, reservedNames).text;
  }
  return {
    quote,
    render,
    renderAnnotated,
    promote,
    type: reflection.type,
    getTypeArg: reflection.getTypeArg,
    close() {
      preservesGlobal = undefined;
      reflection.close();
    },
    identifier: (name: string) => identifier(name, false),
    freshIdentifier: (hint = "tmp") => identifier(hint, true),
    emptyStatements: () => quote("stmt", [""], []),
  };
}
