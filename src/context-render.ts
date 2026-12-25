/** Insert only erased native boundaries into authenticated quote insertion
 * ranges. This is position bookkeeping, not a decision about type safety;
 * the caller must certify the resulting native program before invoking a
 * residual builder or emitting any candidate. */
import type {
  CaptureOccurrence,
  QuoteContextOccurrence,
  RenderedExpression,
} from "./capture-types.ts";
import {
  type ContextBinding,
  type RenderedContextRecipe,
  renderContextRecipe,
} from "./quote-context.ts";
import type { TypeOccurrence } from "./type-recipe.ts";

export type ContextMode = "bare" | "construction" | "inferred";

interface Range {
  readonly start: number;
  readonly end: number;
}
export interface ContextTypeRange extends Range {
  /** Relative to the exact native type syntax inside the driver's parens. */
  readonly bindings: readonly ContextBinding[];
}
export interface ContextBoundary extends QuoteContextOccurrence {
  readonly mode: ContextMode;
  readonly raw: Range;
  readonly whole: Range;
  readonly C?: ContextTypeRange;
  readonly I?: ContextTypeRange;
}
export interface ContextRendering extends RenderedExpression {
  readonly boundaries: readonly ContextBoundary[];
}

interface Insertion {
  readonly occurrence: QuoteContextOccurrence;
  readonly mode: ContextMode;
  readonly index: number;
  rawStart?: number;
  wholeStart?: number;
  boundary?: ContextBoundary;
}

interface Point {
  readonly at: number;
  readonly before: number;
  readonly after: number;
}

/** Context parts are well nested and may be adjacent, but never cross or
 * alias the same range. Markers belong to the actual cloned occurrence. */
export function renderQuoteContexts(
  result: RenderedExpression,
  modes: readonly ContextMode[],
): ContextRendering {
  const contexts = result.contexts ?? [];
  if (contexts.length !== modes.length) {
    throw new Error("Missing candidate mode for quote context");
  }
  const insertions: Insertion[] = contexts.map((occurrence, index) => ({
    occurrence,
    index,
    mode: modes[index],
  }));
  const order = [...insertions].sort((a, b) => a.occurrence.start - b.occurrence.start);
  const nested: Insertion[] = [];
  for (const insertion of order) {
    const { start, end, meta, observed } = insertion.occurrence;
    while (nested.length && nested[nested.length - 1].occurrence.end <= start) {
      nested.pop();
    }
    const outer = nested.at(-1)?.occurrence;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= end ||
      result.text.length < end ||
      (outer && (outer.start === start || outer.end <= end)) ||
      observed.some((o) => !Number.isSafeInteger(o.offset) || o.offset < start || o.offset >= end)
    ) {
      throw new Error(`${meta.at}: invalid or overlapping quote construction range`);
    }
    nested.push(insertion);
  }
  const events = insertions
    .flatMap((i) => [
      { at: i.occurrence.start, beginning: true, insertion: i },
      { at: i.occurrence.end, beginning: false, insertion: i },
    ])
    // For adjacent occurrences an ending boundary precedes a beginning.
    .sort((a, b) => a.at - b.at || Number(a.beginning) - Number(b.beginning));
  const points: Point[] = [];
  const extraTypes: TypeOccurrence[] = [];
  const extraCaptures: CaptureOccurrence[] = [];
  let text = "";
  let pos = 0;

  function appendRecipe(recipe: RenderedContextRecipe): ContextTypeRange {
    text += "(";
    const start = text.length;
    text += recipe.text;
    extraTypes.push(
      ...recipe.types.map((use) => ({ ...use, start: start + use.start, end: start + use.end })),
    );
    extraCaptures.push(
      ...recipe.occurrences.map((use) => ({
        ...use,
        start: start + use.start,
        end: start + use.end,
      })),
    );
    const end = text.length;
    text += ")";
    return { start, end, bindings: recipe.bindings };
  }

  for (let i = 0; i < events.length; ) {
    const at = events[i].at;
    text += result.text.slice(pos, at);
    pos = at;
    const before = text.length;
    while (i < events.length && events[i].at === at) {
      const { beginning, insertion } = events[i++];
      const { occurrence, mode } = insertion;
      const { meta, slots } = occurrence;
      if (beginning) {
        insertion.wholeStart = text.length;
        switch (mode) {
          case "construction":
            text += "(((";
            break;
          case "inferred":
            text += "((";
            break;
        }
        insertion.rawStart = text.length;
      } else {
        const raw = { start: insertion.rawStart ?? -1, end: text.length };
        if (raw.start < 0 || insertion.wholeStart === undefined || raw.end <= raw.start) {
          throw new Error(`${meta.at}: invalid quote construction boundary`);
        }
        let C: ContextTypeRange | undefined;
        let I: ContextTypeRange | undefined;
        if (mode === "construction") {
          if (!meta.C) {
            throw new Error(`${meta.at}: native construction type is absent`);
          }
          text += ") as ";
          C = appendRecipe(renderContextRecipe(meta.C, slots));
          text += ")";
        }
        if (mode !== "bare") {
          if (!meta.I) {
            throw new Error(`${meta.at}: native inferred type is unavailable`);
          }
          text += mode === "inferred" ? ") as " : " as ";
          I = appendRecipe(renderContextRecipe(meta.I, slots));
          text += ")";
        }
        insertion.boundary = {
          ...occurrence,
          start: raw.start,
          end: raw.end,
          mode,
          raw,
          whole: { start: insertion.wholeStart, end: text.length },
          C,
          I,
        };
      }
    }
    points.push({ at, before, after: text.length });
  }
  text += result.text.slice(pos);

  /** A token start is after an insertion at that boundary, its exclusive
   * end stays before it. Captured bytes are never interrupted by a marker. */
  function move(offset: number, end = false) {
    let left = 0;
    let right = points.length;
    while (left < right) {
      const middle = (left + right) >>> 1;
      if (points[middle].at <= offset) {
        left = middle + 1;
      } else {
        right = middle;
      }
    }
    const point = points[left - 1];
    if (!point) {
      return offset;
    }
    return offset === point.at && end ? point.before : offset + point.after - point.at;
  }
  function range<T extends Range>(value: T): T {
    return { ...value, start: move(value.start), end: move(value.end, true) };
  }
  const boundaries = insertions.map(({ occurrence, boundary }) => {
    if (!boundary) {
      throw new Error(`${occurrence.meta.at}: missing native quote context boundary`);
    }
    return {
      ...boundary,
      observed: occurrence.observed.map((o) => ({ ...o, offset: move(o.offset) })),
    };
  });
  const occurrences = [...result.occurrences.map(range), ...extraCaptures].sort(
    (a, b) => a.start - b.start,
  );
  const types = [...(result.types ?? []).map(range), ...extraTypes].sort(
    (a, b) => a.start - b.start,
  );
  return {
    ...result,
    text,
    occurrences,
    types,
    contexts: boundaries,
    retainedContexts: result.retainedContexts?.map((context) => ({
      ...range(context),
      raw: range(context.raw),
      whole: range(context.whole),
      C: context.C && range(context.C),
      I: context.I && range(context.I),
      observed: context.observed.map((o) => ({ ...o, offset: move(o.offset) })),
    })),
    runtimeImports: result.runtimeImports?.map(range),
    callees: result.callees?.map(range),
    boundaries,
  };
}
