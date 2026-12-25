/**
 * Content projection for .tmacro modules. We recognize only two new delimiters;
 * TypeScript's own scanner and parser handle the contents, including splice
 * positions. No macro implementation is evaluated while constructing a projection.
 * All offsets are JS/TypeScript UTF-16 code units, half-open.
 */
import {
  type HoleRegion,
  type ProjectionDiagnostic,
  type QuoteRegion,
  type Range,
  type Region,
  readMacro,
} from "./reader.ts";

export type {
  HoleRegion,
  ProjectionDiagnostic,
  QuoteRegion,
  Range,
  Region,
  Slot,
} from "./reader.ts";

export interface VerbatimSpan {
  sourceStart: number;
  generatedStart: number;
  length: number;
  stage: number;
}
interface HoverAlias {
  readonly sourceStart: number;
  readonly sourceLength: number;
  readonly generatedCopy: number;
  readonly generatedStart: number;
  readonly generatedLength: number;
}
export interface Projection {
  /** Exact native placeholder for each original splice, not its relocated operand. */
  holeSites: ReadonlyMap<number, number>;
  /** Generated name offsets of the separate value witness and native type
   * alias for each authored reflected type hole. Both are proof-only. */
  typeHoles: ReadonlyMap<number, { witness: number; alias: number }>;
  /** Exact private helper call start for each authored quote. */
  quoteSites: ReadonlyMap<number, number>;
  text: string;
  /** End of projected implementation, immediately before synthetic declarations. */
  implementationEnd: number;
  spans: VerbatimSpan[];
  hoverAliases: HoverAlias[];
  diagnostics: ProjectionDiagnostic[];
  quotes: QuoteRegion[];
  /** A witness checked in build scope, and where its placeholder actually occurs. */
  relocated: { sourceStart: number; sourceEnd: number; generatedUse: number }[];
}
export interface SourceEdit extends Range {
  text: string;
}
export interface LowerOptions {
  edits?: readonly SourceEdit[];
  /** @deprecated Intrinsic edits are always resolved by the checker. */
  rewriteReflect?: boolean;
  runtimeName?: string;
  meta?: (quoteStart: number, chunks: Range[], holes: Range[]) => object;
}

function helperPrefix(source: string, names: ReadonlySet<string>) {
  let p = "__tmacro_";
  while (source.includes(p) || [...names].some((n) => n.startsWith(p))) {
    p += "_";
  }
  return p;
}
function declarations(p: string) {
  return `\nimport type * as ${p}meta from "mprog.ts/meta";
declare function ${p}scope<T>(body:()=>T):T;
declare function ${p}quote<T>(body:()=>T): ${p}meta.Quote<T>;
declare function ${p}statements(body:()=>void): ${p}meta.Statements;
declare function ${p}expr<T>(value:${p}meta.Quote<T>):T;
declare function ${p}expr<T extends string|number|boolean|bigint|null|undefined>(value:T):T;
declare function ${p}expr(value:${p}meta.Identifier):unknown;
declare function ${p}stmt(value:${p}meta.Statements|readonly ${p}meta.Statements[]|${p}meta.Quote<unknown>):void;
declare function ${p}id(value:${p}meta.Identifier):void;
type ${p}type<R extends ${p}meta.Type<unknown>>=R extends ${p}meta.Type<infer T>?T:never;
export {};
`;
}

export interface CheckedCallee extends Range {
  /** Private native type from the canonical caller shim, never emitted. */
  readonly view: string;
  /** The ordinary host projection uses residual calls at stage 1+. The
   * editor's dual-view projection can also certify the exact build stage. */
  readonly stage?: number;
  readonly leadingTerminator?: boolean;
  readonly kind?: "expression" | "typeQuery" | "shorthand";
  readonly nameStart?: number;
  readonly hoverMember?: string;
}
export function projectMacro(source: string, callees: readonly CheckedCallee[] = []): Projection {
  const { roots, quotes, diagnostics, names } = readMacro(source);
  const relocated: Projection["relocated"] = [];
  const holeSites = new Map<number, number>();
  const typeWitnesses = new Map<number, number>();
  const typeHoles = new Map<number, { witness: number; alias: number }>();
  const quoteSites = new Map<number, number>();
  const p = helperPrefix(source, names);
  const spans: VerbatimSpan[] = [];
  const hoverAliases: HoverAlias[] = [];
  let text = "";
  function verbatim(lo: number, hi: number, stage: number) {
    if (hi <= lo) {
      return;
    }
    spans.push({ sourceStart: lo, generatedStart: text.length, length: hi - lo, stage });
    text += source.slice(lo, hi);
  }
  function raw(lo: number, hi: number, stage: number) {
    let pos = lo;
    for (const call of callees) {
      if (
        (call.stage === undefined ? stage === 0 : call.stage !== stage) ||
        call.start < pos ||
        call.end > hi
      ) {
        continue;
      }
      verbatim(pos, call.start, stage);
      const nameStart = call.nameStart ?? call.start;
      if (call.kind === "shorthand") {
        text += `${source.slice(call.start, call.end)}:`;
      }
      if (call.kind !== "typeQuery") {
        text += call.leadingTerminator ? ";(" : "(";
      }
      const generatedCopy = text.length;
      verbatim(nameStart, call.end, stage);
      // This non-verbatim alias is hover-only. Exact edits, definitions and
      // completion continue to use the authored identifier copied above.
      const tail = call.kind === "typeQuery" ? call.view : ` as unknown as ${call.view}`;
      if (call.hoverMember) {
        hoverAliases.push({
          sourceStart: nameStart,
          sourceLength: call.end - nameStart,
          generatedCopy,
          generatedStart: text.length + tail.length - call.hoverMember.length,
          generatedLength: call.hoverMember.length,
        });
      }
      text += tail + (call.kind === "typeQuery" ? "" : ")");
      pos = call.end;
    }
    verbatim(pos, hi, stage);
  }
  function body(lo: number, hi: number, children: Region[], stage: number, owner?: QuoteRegion) {
    function copy(start: number, end: number) {
      const stop = owner?.inertSemicolon;
      if (stop === undefined || stop < start || stop >= end) {
        raw(start, end, stage);
        return;
      }
      raw(start, stop, stage);
      text += " ";
      raw(stop + 1, end, stage);
    }
    let pos = lo;
    for (const child of children) {
      copy(pos, child.start);
      if (child.tag === "quote") {
        quote(child, stage);
      } else {
        hole(child, stage, owner);
      }
      pos = child.end;
    }
    copy(pos, hi);
  }
  const contents = (h: HoleRegion, stage: number) =>
    body(h.bodyStart, h.bodyEnd, h.children, stage);
  function hole(h: HoleRegion, stage: number, q?: QuoteRegion) {
    const name = q && bindings.get(q)?.get(h);
    text += " "; // `typeof~{value}` must not merge with a synthetic identifier.
    if (h.category === "type" || name !== undefined) {
      holeSites.set(h.start, text.length);
      relocated.push({ sourceStart: h.bodyStart, sourceEnd: h.bodyEnd, generatedUse: text.length });
      text += `${name ?? `${p}hole${h.start}<typeof ${p}t${h.start}>`} `;
      return;
    }
    if (h.groupCall) {
      text += "(";
    }
    holeSites.set(h.start, text.length);
    text += `${p + (h.category === "stmt" ? "stmt" : "expr")}((`;
    contents(h, stage - 1);
    text += h.groupCall ? "\n)))" : "\n))";
  }
  const bindings = new Map<QuoteRegion, Map<HoleRegion, string>>();
  function quote(q: QuoteRegion, stage: number) {
    // Validate every operand, including each use of a reusable identifier.
    // The stage checker compares these relocated witnesses at their receiver's
    // native scope. Runtime identifier ownership is checked by token identity.
    const spelling = (h: HoleRegion) => source.slice(h.bodyStart, h.bodyEnd).trim();
    const binders = new Map<string, string>();
    for (const h of q.holes) {
      if (h.category === "ident" && !binders.has(spelling(h))) {
        binders.set(spelling(h), `${p}name_${q.start}_${h.start}`);
      }
    }
    const names = new Map<HoleRegion, string>();
    for (const h of q.holes) {
      const name = binders.get(spelling(h));
      if (name && h.category !== "type") {
        names.set(h, name);
      }
    }
    bindings.set(q, names);
    const witnesses = q.holes.filter((h) => h.category === "type" || names.has(h));
    if (witnesses.length) {
      text += `${p}scope(()=>{`;
      for (const h of witnesses) {
        if (h.category === "type") {
          text += "const ";
          typeWitnesses.set(h.start, text.length);
          text += `${p}t${h.start}=(`;
        } else {
          text += `${p}id((`;
        }
        contents(h, stage);
        text += h.category === "type" ? "\n);" : "\n));";
      }
      text += "return ";
    }
    quoteSites.set(q.start, text.length);
    text += p + (q.kind === "expr" ? "quote(()=>(" : "statements(()=>{");
    body(q.bodyStart, q.bodyEnd, q.children, stage + 1, q);
    text += q.kind === "expr" ? "\n))" : "\n})";
    if (witnesses.length) {
      text += ";})";
    }
  }
  body(0, source.length, roots, 0);
  const implementationEnd = text.length;
  text += declarations(p);
  // A native printer can replace "typeof witness" with its carrier Type<T>.
  // An individual alias still identifies which authored hole supplied it,
  // even when several different tokens share that same static T.
  for (const [start, witness] of typeWitnesses) {
    text += "type ";
    typeHoles.set(start, { witness, alias: text.length });
    text += `${p}hole${start}<R extends ${p}meta.Type<unknown>>=${p}type<R>;\n`;
  }
  return {
    text,
    implementationEnd,
    spans,
    hoverAliases,
    quotes,
    diagnostics,
    relocated,
    holeSites,
    typeHoles,
    quoteSites,
  };
}

/**
 * Lower macro implementations to ordinary build-time TypeScript. Static source
 * is data passed to the runtime; splice callbacks execute in the enclosing
 * stage. The compiler supplies resolved-symbol edits/metadata for hygiene.
 */
export function lowerMacro(source: string, options: LowerOptions = {}): string {
  const { roots, quotes, diagnostics } = readMacro(source);
  if (diagnostics.length) {
    throw new SyntaxError(diagnostics.map((d) => `${d.message} (offset ${d.start})`).join("\n"));
  }
  const edits: SourceEdit[] = [...(options.edits ?? [])];
  for (const { inertSemicolon: pos, holes } of quotes) {
    for (const hole of holes) {
      if (hole.statementSemicolon !== undefined) {
        edits.push({ start: hole.statementSemicolon, end: hole.statementSemicolon + 1, text: " " });
      }
    }
    if (pos !== undefined) {
      edits.push({ start: pos, end: pos + 1, text: " " });
    }
  }
  edits.sort((a, b) => a.start - b.start || b.end - a.end);
  function slice(start: number, end: number) {
    let ret = "";
    let pos = start;
    for (const e of edits) {
      if (e.start < pos || e.end > end || e.start >= end) {
        continue;
      }
      ret += source.slice(pos, e.start) + e.text;
      pos = e.end;
    }
    return ret + source.slice(pos, end);
  }
  const runtimeName = options.runtimeName ?? "__rt";
  const frameName = `${runtimeName}$scope`;
  function convert(lo: number, hi: number, children: Region[], parentFrame?: string): string {
    let out = "";
    let pos = lo;
    for (const r of children) {
      out += slice(pos, r.start);
      if (r.tag !== "quote") {
        throw new SyntaxError("Splice outside quote.");
      }
      const chunks: Range[] = [];
      const holes = r.holes;
      const values: string[] = [];
      let start = r.bodyStart;
      for (const h of holes) {
        chunks.push({ start, end: h.start });
        start = h.end;
        // Ordinary JS closure capture, including user callbacks saved for
        // later, preserves the exact enclosing evaluation of each binder.
        const frame = options.meta && h.children.length ? frameName : undefined;
        values.push(`(${frame ?? ""})=>(${convert(h.bodyStart, h.bodyEnd, h.children, frame)}\n)`);
      }
      chunks.push({ start, end: r.bodyEnd });
      const staticParts = chunks.map((c) => slice(c.start, c.end));
      let meta = options.meta?.(r.start, chunks, holes);
      if (r.kind === "stmt" || holes.some((h) => h.leadingTerminator)) {
        meta = {
          ...meta,
          trailingTerminator: r.kind === "stmt" ? !!r.trailingTerminator : undefined,
          leadingTerminators: holes.some((h) => h.leadingTerminator)
            ? holes.map((h) => !!h.leadingTerminator)
            : undefined,
        };
      }
      out +=
        runtimeName +
        ".quote(" +
        JSON.stringify(r.kind) +
        "," +
        JSON.stringify(staticParts) +
        ",[" +
        values.join(",") +
        "]," +
        JSON.stringify(holes.map((h) => h.category)) +
        (meta === undefined && !parentFrame ? "" : `,${JSON.stringify(meta ?? {})}`) +
        (parentFrame ? `,${parentFrame}` : "") +
        ")";
      pos = r.end;
    }
    return out + slice(pos, hi);
  }
  return convert(0, source.length, roots);
}

/** Map edits only when the entire span is verbatim; never return an edit into
 * scaffolding or smear it across a quote/splice boundary. */
export function originalRange(p: Projection, pos: number, length: number): Range | undefined {
  if (
    !Number.isSafeInteger(pos) ||
    !Number.isSafeInteger(length) ||
    pos < 0 ||
    length < 0 ||
    pos + length > p.implementationEnd
  ) {
    return;
  }
  if (length > 0) {
    const span = p.spans.find(
      (s) => pos >= s.generatedStart && pos + length <= s.generatedStart + s.length,
    );
    if (!span) {
      return;
    }
    const start = span.sourceStart + pos - span.generatedStart;
    return { start, end: start + length };
  }
  // Insertions at a synthetic seam have a different answer depending on
  // which side owns the cursor. Don't guess. Genuine document ends are safe.
  if (!p.spans.length && pos === 0 && p.implementationEnd === 0) {
    return { start: 0, end: 0 };
  }
  for (const [i, s] of p.spans.entries()) {
    const last = s.generatedStart + s.length;
    if (pos < s.generatedStart || pos > last) {
      continue;
    }
    const offset = s.sourceStart + pos - s.generatedStart;
    const next = p.spans[i + 1];
    if (
      (pos > s.generatedStart && pos < last) ||
      (pos === 0 && offset === 0) ||
      (pos === p.implementationEnd && pos === last) ||
      (pos === last &&
        next?.generatedStart === pos &&
        next.sourceStart === offset &&
        next.stage === s.stage)
    ) {
      return { start: offset, end: offset };
    }
  }
}
