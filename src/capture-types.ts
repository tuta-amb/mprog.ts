import type { ContextBoundary } from "./context-render.ts";

/** Internal boundary between the native caller checker and fragment rendering.
 * A capture's identity, not just its text, refers to its binding evidence.
 * Ranges are half-open UTF-16 offsets in the returned expansion text.
 */
/** The actual native argument type of a checked inline function value.
 * References and member calls never receive this value-only boundary. */
export interface InlineCallableWitness {
  readonly at: string;
  /** A genuine obligation outlives an unavailable portable spelling. Only
   * a surviving use needs this receipt; dropping the value is inert. */
  readonly recipe?: import("./type-recipe.ts").TypeRecipe;
}
export interface CapturedExpression {
  readonly text: string;
  readonly inlineCallable?: InlineCallableWitness;
  /** Already-proved authored quotes wholly inside this actual caller capture.
   * A new macro may retain or discard them, never infer a fresh author context. */
  readonly retainedContexts?: readonly RetainedQuoteContext[];
}
export interface CaptureOccurrence {
  readonly typeHole?: string;
  readonly start: number;
  readonly end: number;
  readonly capture: CapturedExpression;
}
/** An authenticated direct macro reference in generated application syntax.
 * None of these names or source ranges come from inspecting user strings. */
export interface ResidualTarget {
  readonly file: string;
  readonly name: string;
}
export interface ResidualCallee {
  readonly start: number;
  readonly end: number;
  readonly target: ResidualTarget;
  readonly at: string;
}
export interface RuntimeOccurrence {
  readonly start: number;
  readonly end: number;
  readonly ref: import("./configured-runtime.ts").RuntimeReference;
}
/** A generic builder parameter has a native name; a type splice has only its
 * quote-relative ordinal. These two kinds of slot cannot collide. */
export type ContextSlot = string | number;
/** A single surviving insertion of an authored expression quote. Native
 * frame tokens never leave the runtime. The caller gets only their recipes
 * and exact UTF-16 evidence ranges. Captured caller syntax has no such record. */
export interface QuoteContextOccurrence {
  /** Driver-named value occurrences rendered inside this particular quote. Private typeof witnesses may only borrow these aliases. */
  readonly runtimeValues?: readonly {
    readonly name: string;
    readonly ref: RuntimeOccurrence["ref"];
  }[];
  readonly start: number;
  readonly end: number;
  readonly meta: import("./quote-context.ts").QuoteContextMeta;
  readonly slots: readonly {
    readonly name: ContextSlot;
    readonly recipe: import("./type-recipe.ts").TypeRecipe;
  }[];
  readonly observed: readonly {
    readonly offset: number;
    readonly observation: import("./quote-context.ts").ContextObservation;
  }[];
}
/** A prior proof moves through caller syntax with its original authority,
 * not a new application slot. Receipts stay opaque to the trusted renderer. */
export interface RetainedQuoteContext extends ContextBoundary {
  readonly receipts?: ReadonlyMap<string, CapturedExpression>;
}
export function offsetRetainedContext<T extends ContextBoundary>(context: T, delta: number): T {
  const move = <R extends { start: number; end: number }>(range: R): R => ({
    ...range,
    start: range.start + delta,
    end: range.end + delta,
  });
  return {
    ...move(context),
    raw: move(context.raw),
    whole: move(context.whole),
    C: context.C && move(context.C),
    I: context.I && move(context.I),
    observed: context.observed.map((o) => ({ ...o, offset: o.offset + delta })),
  };
}
export interface RenderedExpression {
  readonly runtimeImports?: readonly RuntimeOccurrence[];
  readonly retainedContexts?: readonly RetainedQuoteContext[];
  readonly contexts?: readonly QuoteContextOccurrence[];
  readonly types?: readonly import("./type-recipe.ts").TypeOccurrence[];
  readonly callees?: readonly ResidualCallee[];
  readonly text: string;
  readonly occurrences: readonly CaptureOccurrence[];
}
