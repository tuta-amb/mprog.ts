/** A build-local provenance map. A copied byte keeps its diagnostic origin but
 * is a new occurrence: binders in two copies must never acquire one identity.
 * No native AST/checker object survives the snapshot that produced evidence. */
import * as ts from "typescript/ast";
import type { Checker } from "typescript/sync";
import {
  type Atom,
  arrayFacts,
  assignmentPattern,
  type CaptureFacts,
  capturedReturnSite,
  inspectCapture,
  typeFacts,
} from "./capture-evidence.ts";
import {
  type CapturedExpression,
  type CaptureOccurrence,
  type InlineCallableWitness,
  offsetRetainedContext,
  type RetainedQuoteContext,
} from "./capture-types.ts";
import {
  type ArrayCheck,
  type ArrayProof,
  checkArrays,
  type OpenPeer,
  type SelectArrayPeer,
  sameAtom,
} from "./captured-array.ts";
import { concreteSignature } from "./captured-callable.ts";

import { appendOriginRun, type MapProvenance, type OriginRun } from "./source-map-provenance.ts";

export type { CapturedExpression, CaptureOccurrence } from "./capture-types.ts";
export interface CaptureEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly occurrences?: readonly CaptureOccurrence[];
  readonly generation?: number;
  readonly receiverOrigin?: string;
}

interface Span {
  readonly length: number;
  readonly birth: number;
  readonly byte: number;
  readonly file: string;
  readonly original: number;
  /** Generated text points at a call; copied source keeps exact UTF-16 offsets. */
  readonly exact: boolean;
  readonly generation: number;
  readonly receiverOrigin?: string;
}

function callableFacts(
  node: ts.Node,
  checker: Checker,
  anchor: (node: ts.Node) => Atom,
): CaptureFacts | undefined {
  const sig = concreteSignature(checker, checker.getTypeAtLocation(node));
  const declaration = sig?.declaration?.resolve();
  return sig && declaration
    ? {
        label: "original callable declaration and return",
        atoms: [
          anchor(declaration),
          ...typeFacts(checker.getReturnTypeOfSignature(sig), checker, anchor),
        ],
      }
    : undefined;
}

interface Site {
  readonly scalarBase?: readonly string[];
  readonly queryLocal?: readonly Atom[];
  readonly unavailable?: true;
  readonly callable?: true;
  readonly typeHole?: string;
  readonly array?: ArrayProof;
  readonly opaque?: true;
  readonly query?: boolean;
  readonly start: number;
  readonly end: number;
  readonly kind: ts.SyntaxKind;
  readonly label: string;
  readonly atoms: readonly Atom[];
}
/** Only the donor may offer a base-type alternative; a narrower observation
 * at the destination cannot offer its own widening and thereby self-certify. */
function matchesFacts(expected: Site, observed: CaptureFacts | undefined | false): boolean {
  if (!observed || observed.unavailable || expected.unavailable) {
    return false;
  }
  const match = (atoms: readonly Atom[]) =>
    observed.atoms.length === atoms.length && observed.atoms.every((a, i) => sameAtom(a, atoms[i]));
  return match(expected.atoms) || (!!expected.scalarBase && match(expected.scalarBase));
}

interface FileState {
  spans: Span[];
  sites: Site[];
  readonly originalText: string;
}
interface Capture {
  readonly sites: Site[];
  readonly spans: Span[];
  readonly peerOnly?: true;
}

function slice(spans: readonly Span[], start: number, end: number) {
  const result: Span[] = [];
  let position = 0;
  for (const span of spans) {
    const next = position + span.length;
    const from = Math.max(position, start);
    const to = Math.min(next, end);
    if (from < to) {
      const skip = from - position;
      result.push({
        ...span,
        byte: span.byte + skip,
        original: span.original + (span.exact ? skip : 0),
        length: to - from,
      });
    }
    if (next >= end) {
      break;
    }
    position = next;
  }
  return result;
}

function at(spans: readonly Span[], position: number) {
  let start = 0;
  for (const [index, span] of spans.entries()) {
    if (position < start + span.length || index === spans.length - 1) {
      return { span, within: position - start };
    }
    start += span.length;
  }
}

/** Move a checked native node through edits. A removed node ceases to impose
 * requirements; a surviving enclosing call may contain a replaced child. */
function shifted(site: Site, edits: readonly CaptureEdit[]): Site | undefined {
  let start = site.start;
  let end = site.end;
  for (const e of edits) {
    const delta = e.text.length - (e.end - e.start);
    if (e.end <= site.start) {
      start += delta;
      end += delta;
    } else if (e.start < site.end) {
      if (e.start <= site.start && site.end <= e.end) {
        return;
      }
      if (e.start < site.start || site.end < e.end) {
        return;
      }
      end += delta;
    }
  }
  return { ...site, start, end };
}

export class CaptureLedger {
  readonly #files = new Map<string, FileState>();
  readonly #names = new Map<string, string>();
  readonly #caps = new WeakMap<CapturedExpression, Capture>();
  #nextBirth = 0;

  #file(file: string) {
    const state = this.#files.get(file);
    if (!state) {
      throw new Error("Capture ledger has no registered source: " + file);
    }
    return state;
  }

  /** A duplicated capture deliberately gets a fresh binder birth. Its exact
   * declaration evidence was instead replayed by verify() in this snapshot. */
  hasCaptureAt(file: string, id: ts.Identifier): boolean {
    return this.#file(file).sites.some(
      (s) => s.kind === id.kind && s.start === id.getStart() && s.end === id.end,
    );
  }

  identity(file: string, offset: number): string {
    const point = at(this.#file(file).spans, offset);
    return point ? point.span.birth + ":" + (point.span.byte + point.within) : "empty:" + file;
  }

  depth(file: string, offset: number): number {
    return at(this.#file(file).spans, offset)?.span.generation ?? 0;
  }

  #source(file: string, offset: number) {
    const point = at(this.#file(file).spans, offset);
    return point
      ? {
          file: point.span.file,
          offset: point.span.original + (point.span.exact ? point.within : 0),
        }
      : { file, offset };
  }

  origin(file: string, offset: number) {
    const source = this.#source(file, offset);
    const lines = this.#file(source.file)
      .originalText.slice(0, source.offset)
      .split(/\r\n|[\n\r\u2028\u2029]/u);
    return { ...source, line: lines.length, column: lines[lines.length - 1].length + 1 };
  }

  /** Project only the final checked applications. Even identical replacement text
   * can be synthetic or belong to a different authored location. */
  provenance(expanded: Readonly<Record<string, string>>): MapProvenance {
    const result: MapProvenance[number][] = [];
    for (const [file, text] of Object.entries(expanded)) {
      const { originalText, spans } = this.#file(file);
      const runs: OriginRun[] = [];
      let covered = 0;
      let identity = originalText === text;
      for (const span of spans) {
        if (!span.length) {
          continue; // The initial ledger of an empty source has one zero-length span.
        }
        identity &&= span.exact && span.file === file && span.original === covered;
        appendOriginRun(runs, span.exact ? [span.length, span.file, span.original] : [span.length]);
        covered += span.length;
      }
      if (covered !== text.length) {
        throw new Error(`${file}: capture coverage differs from the final checked source length.`);
      }
      if (!identity) {
        result.push([file, runs]);
      }
    }
    return result;
  }

  /** Stable across native revisions, including clones of the same source. */
  declarationId(node: ts.Node, position = node.getStart()): string {
    const path = node.getSourceFile().fileName;
    const file = this.#names.get(path);
    // Compiler library and shim declarations do not participate in application edits.
    return file
      ? node.kind + "/" + this.identity(file, position)
      : JSON.stringify([path, node.kind, position]);
  }

  /** Provenance of an actual native occurrence in the current snapshot.
   * Synthetic erasure witnesses and copied syntax are distinct from original
   * authored declarations, even if their source positions agree. */
  declarationOrigin(node: ts.Node, position = node.getStart()) {
    const file = this.#names.get(node.getSourceFile().fileName);
    const point = file && at(this.#file(file).spans, position);
    if (!point) {
      return;
    }
    return {
      file: point.span.file,
      offset: point.span.original + (point.span.exact ? point.within : 0),
      synthesized: !point.span.exact,
      generation: point.span.generation,
    };
  }

  /** Only the compiler writes this certificate onto the native result type.
   * Ordinary authored casts never receive it. A genuine capture copies it. */
  sealedReceiver(node: ts.Node, position = node.getStart()) {
    const file = this.#names.get(node.getSourceFile().fileName);
    return file ? at(this.#file(file).spans, position)?.span.receiverOrigin : undefined;
  }

  capture(
    file: string,
    expression: ts.Node,
    checker: Checker,
    query = false,
    liveContexts: readonly RetainedQuoteContext[] = [],
    inlineCallable?: InlineCallableWitness,
  ): CapturedExpression {
    let directInline: ts.Node | undefined;
    if (inlineCallable) {
      let value = expression;
      while (ts.isParenthesizedExpression(value)) {
        value = value.expression;
      }
      if (query || !(ts.isArrowFunction(value) || ts.isFunctionExpression(value))) {
        throw new Error("A native inline callable witness needs an actual function literal");
      }
      directInline = value;
    }
    const start = expression.getStart();
    const retainedContexts = liveContexts
      .filter((c) => start <= c.whole.start && c.whole.end <= expression.end)
      .map((c) => offsetRetainedContext(c, -start));
    const token = Object.freeze({
      text: expression.getText(),
      ...(inlineCallable ? { inlineCallable: Object.freeze({ ...inlineCallable }) } : {}),
      ...(retainedContexts.length ? { retainedContexts: Object.freeze(retainedContexts) } : {}),
    });
    const sites: Site[] = [];
    const shapes: Site[] = [];
    const prior = this.#file(file).sites.filter(
      (s) => (s.array || s.queryLocal) && start <= s.start && s.end <= expression.end,
    );
    const local = new Map<string, Atom>();
    const id = (d: ts.Node) => this.declarationId(d);
    const anchor = (node: ts.Node): Atom => {
      if (
        node.getSourceFile() === expression.getSourceFile() &&
        node.getStart() >= start &&
        node.end <= expression.end
      ) {
        return { relative: node.getStart() - start, kind: node.kind };
      }
      return this.declarationId(node);
    };
    function walk(node: ts.Node): void {
      if (prior.length) {
        local.set(id(node), { kind: node.kind, relative: node.getStart() - start });
      }
      if (!query && ts.isArrayLiteralExpression(node) && !assignmentPattern(node)) {
        shapes.push({
          start: node.getStart() - start,
          end: node.end - start,
          kind: node.kind,
          array: { bindings: [] },
          ...arrayFacts(node, checker, anchor),
        });
      }
      // The direct literal's own retained receipt already certifies its
      // outward type. Nested functions have no such erased value boundary.
      // A recapture of an already checked local query may contain only the
      // query, not its declaration. Preserve that original scope below.
      const priorLocalQuery =
        ts.isTypeQueryNode(node) &&
        prior.some(
          (site) => site.queryLocal && site.start === node.getStart() && site.end === node.end,
        );
      const facts =
        !priorLocalQuery && node !== directInline && inspectCapture(node, checker, anchor, query);
      const deferred = capturedReturnSite(node) || ts.isTypeQueryNode(node);
      if (deferred) {
        node.forEachChild(walk); // Report existing lexical/parameter facts before selected types.
      }
      if (facts) {
        // Keep a binding, selected signature or return diagnostic ahead of
        // the more general shape failure it can cause on the same syntax.
        (ts.isArrayLiteralExpression(node) ? shapes : sites).push({
          start: node.getStart() - start,
          end: node.end - start,
          // Value `this` is a ThisKeyword; the same receiver in a type
          // query is an Identifier. Check the original owner in either form.
          kind:
            query && node.kind === ts.SyntaxKind.ThisKeyword ? ts.SyntaxKind.Identifier : node.kind,
          query,
          ...facts,
        });
      }
      if (!deferred) {
        node.forEachChild(walk);
      }
    }
    walk(expression);
    sites.push(...shapes);
    // A later syntax capture may impose additional obligations. It cannot
    // replace the original one with an intervening wider inferred type or
    // lose the exact scope of an already authenticated local query.
    for (const site of prior) {
      const rebind = (a: Atom) => (typeof a === "string" ? (local.get(a) ?? a) : a);
      sites.push({
        ...site,
        start: site.start - start,
        end: site.end - start,
        atoms: site.atoms.map(rebind),
        queryLocal: site.queryLocal?.map(rebind),
        array: site.array && { ...site.array, bindings: site.array.bindings.map(rebind) },
      });
    }
    this.#caps.set(token, { sites, spans: slice(this.#file(file).spans, start, expression.end) });
    return token;
  }

  /** Certify directly from the preflight argument, before any edited result
   * can influence its contextual type. Only current argument tokens qualify. */
  certifyArrays(
    file: string,
    call: ts.CallExpression,
    captures: ReadonlyMap<number, CapturedExpression>,
    checker: Checker,
    open: OpenPeer,
    print: (node: ts.TypeNode) => string,
    select?: SelectArrayPeer,
  ) {
    const checks: ArrayCheck[] = [];
    const source = call.getSourceFile();
    for (const [index, token] of captures) {
      const argument = call.arguments[index];
      if (
        !argument ||
        this.#names.get(source.fileName) !== file ||
        token.text !== argument.getText() ||
        !this.matchesOriginal(token, file, argument.getStart(), argument.end)
      ) {
        continue;
      }
      const start = argument.getStart();
      for (const site of this.#caps.get(token)?.sites ?? []) {
        if (!site.array || site.array.retained || site.array.receipt || site.unavailable) {
          continue;
        }
        const node = ts.getTokenAtPosition(source, start + site.start).parent;
        if (
          !ts.isArrayLiteralExpression(node) ||
          node.getStart() !== start + site.start ||
          node.end !== start + site.end
        ) {
          continue;
        }
        checks.push({
          node,
          proof: site.array,
          donor: { call, index },
          atoms: site.atoms,
          anchor: (d, pos) =>
            d.getSourceFile().fileName === source.fileName && pos >= start && pos < argument.end
              ? { relative: pos - start, kind: d.kind }
              : this.declarationId(d, pos),
        });
      }
    }
    checkArrays(this, source, checker, checks, open, print, select);
  }

  /** The checked macro argument is still present in this ledger while the
   * candidate runs in a private overlay. Diagnostic origin survives copying,
   * so compare the entire ordered birth/byte interval, not just its text. */
  matchesOriginal(capture: CapturedExpression, file: string, start: number, end: number): boolean {
    const stored = this.#caps.get(capture);
    if (
      !stored ||
      stored.peerOnly ||
      start < 0 ||
      end <= start ||
      end - start !== capture.text.length
    ) {
      return false;
    }
    const spans = slice(this.#file(file).spans, start, end);
    return (
      spans.length > 0 &&
      spans.length === stored.spans.length &&
      spans.every((s, i) => {
        const original = stored.spans[i];
        return (
          s.birth === original.birth && s.byte === original.byte && s.length === original.length
        );
      })
    );
  }

  apply(file: string, edits: readonly CaptureEdit[]): void {
    if (!edits.length) {
      return;
    }
    const state = this.#file(file);
    const ordered = [...edits].sort((a, b) => a.start - b.start);
    const spans: Span[] = [];
    const added: { site: Site; base: number }[] = [];
    let oldPos = 0;
    let newPos = 0;
    for (const edit of ordered) {
      if (edit.start < oldPos || edit.end < edit.start) {
        throw new Error("Overlapping capture ledger edits");
      }
      spans.push(...slice(state.spans, oldPos, edit.start));
      newPos += edit.start - oldPos;
      const source = this.#source(file, edit.start);
      const birth = ++this.#nextBirth;
      const generation = edit.generation ?? this.depth(file, edit.start);
      let byte = 0;
      const generated = (end: number) => {
        if (end > byte) {
          spans.push({
            length: end - byte,
            file: source.file,
            original: source.offset,
            exact: false,
            birth,
            byte,
            generation,
            receiverOrigin: edit.receiverOrigin,
          });
        }
        byte = end;
      };
      for (const item of edit.occurrences ?? []) {
        const capture = this.#caps.get(item.capture);
        if (
          !capture ||
          capture.peerOnly ||
          item.start < byte ||
          item.end > edit.text.length ||
          item.end - item.start !== item.capture.text.length ||
          edit.text.slice(item.start, item.end) !== item.capture.text
        ) {
          throw new Error("Invalid captured occurrence returned by macro renderer");
        }
        generated(item.start);
        for (const span of capture.spans) {
          spans.push({ ...span, birth, byte, generation });
          byte += span.length;
        }
        for (const site of capture.sites) {
          added.push({
            site: item.typeHole ? { ...site, typeHole: item.typeHole } : site,
            base: newPos + item.start,
          });
        }
      }
      generated(edit.text.length);
      oldPos = edit.end;
      newPos += edit.text.length;
    }
    spans.push(...slice(state.spans, oldPos, Infinity));
    state.spans = spans;
    state.sites = state.sites.flatMap((site) => shifted(site, ordered) ?? []);
    for (const { site, base } of added) {
      const bind = (atom: Atom) =>
        typeof atom === "string"
          ? atom
          : `${atom.kind}/${this.identity(file, base + atom.relative)}`;
      state.sites.push({
        ...site,
        queryLocal: site.queryLocal?.map(bind),
        array: site.array && {
          ...site.array,
          retained: true,
          bindings: site.array.bindings.map(bind),
        },
        start: base + site.start,
        end: base + site.end,
        atoms: site.atoms.map(bind),
      });
    }
  }

  /** Certify a type recipe in a private checker while its original native
   * obligation is still available. The opaque receipt is proof-only: it has
   * no application spans, and apply() may never copy it into actual source. */
  capturePeer(
    expression: ts.Node,
    checker: Checker,
    external: (declaration: ts.Node) => string | undefined,
    callable = false,
  ): CapturedExpression | undefined {
    const start = expression.getStart();
    const source = expression.getSourceFile();
    const token = Object.freeze({ text: expression.getText() });
    const sites: Site[] = [];
    let unavailable = false;
    const anchor = (d: ts.Node): Atom => {
      if (d.getSourceFile() === source && d.getStart() >= start && d.end <= expression.end) {
        return { relative: d.getStart() - start, kind: d.kind };
      }
      const identity = external(d);
      if (identity === undefined) {
        unavailable = true;
      }
      return identity ?? "";
    };
    function walk(n: ts.Node, insideQuery = false) {
      const query = insideQuery || ts.isTypeQueryNode(n);
      const facts = inspectCapture(n, checker, anchor, query);
      unavailable ||= !!facts?.unavailable;
      if (facts) {
        sites.push({
          start: n.getStart() - start,
          end: n.end - start,
          kind: n.kind,
          query,
          ...facts,
        });
      }
      n.forEachChild((child) => walk(child, query));
    }
    walk(expression);
    if (callable) {
      const facts = callableFacts(expression, checker, anchor);
      if (!facts) {
        return;
      }
      sites.push({
        start: 0,
        end: expression.end - start,
        kind: expression.kind,
        callable: true,
        ...facts,
      });
    }
    if (unavailable) {
      return;
    }
    this.#caps.set(token, { sites, spans: [], peerOnly: true });
    return token;
  }

  /** Rebind a genuine copy inside a private proof snapshot, without adding
   * that hypothetical copy to actual source provenance. The caller supplies
   * an inverse anchor for unchanged declarations; synthetic peer bytes are
   * never assigned a real application identity. */
  verifyPeer(
    occurrence: CaptureOccurrence,
    source: ts.SourceFile,
    checker: Checker,
    external: (declaration: ts.Node) => string | undefined,
  ): boolean {
    const { capture, start, end } = occurrence;
    const stored = this.#caps.get(capture);
    if (
      !stored ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end > source.text.length ||
      end - start !== capture.text.length ||
      source.text.slice(start, end) !== capture.text
    ) {
      return false;
    }
    for (const site of stored.sites) {
      const from = start + site.start;
      const to = start + site.end;
      let node: ts.Node | undefined = ts.getTokenAtPosition(source, from);
      while (node && (node.kind !== site.kind || node.getStart() !== from || node.end !== to)) {
        node = node.parent;
      }
      let unavailable = false;
      const anchor = (d: ts.Node): Atom => {
        if (d.getSourceFile() === source && d.getStart() >= start && d.end <= end) {
          return { relative: d.getStart() - start, kind: d.kind };
        }
        const identity = external(d);
        if (identity === undefined) {
          unavailable = true;
        }
        return identity ?? "";
      };
      if (site.array) {
        const facts =
          node &&
          ts.isArrayLiteralExpression(node) &&
          !assignmentPattern(node) &&
          arrayFacts(node, checker, anchor);
        if (
          !facts ||
          unavailable ||
          site.opaque ||
          facts.opaque ||
          facts.unavailable ||
          site.unavailable ||
          facts.atoms.length !== site.atoms.length ||
          facts.atoms.some((a, i) => !sameAtom(a, site.atoms[i]))
        ) {
          return false;
        }
        continue;
      }
      const observed =
        node &&
        (site.callable
          ? callableFacts(node, checker, anchor)
          : inspectCapture(node, checker, anchor, site.query, site.queryLocal ?? []));
      if (unavailable || !matchesFacts(site, observed)) {
        return false;
      }
    }
    return true;
  }

  verify(
    file: string,
    source: ts.SourceFile,
    checker: Checker,
    open?: OpenPeer,
    select?: SelectArrayPeer,
  ): void {
    this.#names.set(source.fileName, file);
    if (!this.#files.has(file)) {
      this.#files.set(file, {
        originalText: source.text,
        sites: [],
        spans: [
          {
            length: source.text.length,
            birth: ++this.#nextBirth,
            byte: 0,
            file,
            original: 0,
            exact: true,
            generation: 0,
          },
        ],
      });
    }
    const changed: ArrayCheck[] = [];
    for (const site of this.#file(file).sites) {
      let node: ts.Node | undefined = ts.getTokenAtPosition(source, site.start);
      // get()("a") has two CallExpressions of the same kind and start. Ascend
      // from its actual token and require both native boundaries, not a name.
      while (
        node &&
        (node.kind !== site.kind || node.getStart() !== site.start || node.end !== site.end)
      ) {
        node = node.parent;
      }
      if (site.array && node && ts.isArrayLiteralExpression(node) && !assignmentPattern(node)) {
        const facts = arrayFacts(node, checker, (d) => this.declarationId(d));
        if (
          !site.opaque &&
          !facts.opaque &&
          !site.unavailable &&
          !facts.unavailable &&
          facts.atoms.length === site.atoms.length &&
          facts.atoms.every((a, i) => a === site.atoms[i])
        ) {
          continue;
        }
        changed.push({
          node,
          proof: site.array,
          atoms: facts.atoms,
          anchor: (d, pos) => this.declarationId(d, pos),
        });
        continue;
      }
      const observed =
        node &&
        inspectCapture(
          node,
          checker,
          (d) => this.declarationId(d),
          site.query,
          site.queryLocal ?? [],
        );
      if (!matchesFacts(site, observed)) {
        const loc = this.origin(file, site.start);
        const hole = site.typeHole ? site.typeHole + ": type splice: " : "";
        if (site.unavailable || observed?.unavailable) {
          throw new Error(
            `${loc.file}:${loc.line}:${loc.column}: ${hole}Cannot certify captured ${site.label} at this insertion.`,
          );
        }
        throw new Error(
          `${loc.file}:${loc.line}:${loc.column}: ${hole}Captured ${site.label} changed when moved; bind it explicitly or keep the original lexical context.`,
        );
      }
    }
    if (changed.length) {
      const verified = open && checkArrays(this, source, checker, changed, open, undefined, select);
      for (const check of changed) {
        if (verified?.has(check)) {
          continue;
        }
        const loc = this.origin(file, check.node.getStart());
        throw new Error(
          `${loc.file}:${loc.line}:${loc.column}: Captured array construction changed when moved; bind it explicitly or keep the original lexical context.`,
        );
      }
    }
  }
}
