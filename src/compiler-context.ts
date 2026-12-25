/** Private quote-context proof overlays. Neither a rendered assertion nor a
 * printed type alone certifies a quote's construction. Bind peers without
 * changing the real operand's contextual position. */
import * as ast from "typescript/ast";
import {
  type Diagnostic,
  formatDiagnostics,
  type Program,
  type Snapshot,
  type Type,
} from "typescript/sync";
import type { CaptureEdit, CaptureLedger } from "./capture.ts";
import {
  type CapturedExpression,
  type CaptureOccurrence,
  offsetRetainedContext,
  type RetainedQuoteContext,
} from "./capture-types.ts";
import {
  type CapturedFormal,
  concreteSignature,
  sameInferredEmptyReturn,
  unwrap,
} from "./captured-callable.ts";
import { callAt, unsuppressedText } from "./compiler-proof.ts";
import { retainsCallableIdentity, retainsTypeIdentity } from "./compiler-result.ts";
import { type AmbientContextAuthority, ambientRootVerifier } from "./context-ambient-root.ts";
import type { ContextBoundary, ContextTypeRange } from "./context-render.ts";
import { callerRuntimeQuery, runtimeField, sameRuntimeValue } from "./context-runtime-value.ts";
import { type ProjectSelector, requireSourceFile } from "./native-project.ts";
import {
  type ContextRecipe,
  contextObservationNode,
  contextOwnerAt,
  contextPeerInsertion,
  nativeIdentifierNames,
  nativeRootClass,
  renderContextRecipe,
  verifyContextBindings,
  verifyContextObservation,
} from "./quote-context.ts";
import { verifyTypeOccurrences } from "./type-proof.ts";
import type { DeclarationAnchor, TypeOccurrence } from "./type-recipe.ts";

interface Range {
  readonly start: number;
  readonly end: number;
}
interface Origin {
  readonly ambient?: AmbientContextAuthority;
  readonly invocation?: {
    readonly module: string;
    readonly name: string;
    readonly file: string;
    readonly start: number;
    readonly occurrences: readonly CaptureOccurrence[];
  };
  readonly original?: Range;
  readonly anchor: DeclarationAnchor;
  readonly ledger: CaptureLedger;
  readonly returnedOperand?: ast.Expression;
}

function offsetRange<T extends Range>(range: T, delta: number): T {
  return { ...range, start: range.start + delta, end: range.end + delta };
}

export type CheckedContext = RetainedQuoteContext;
export const offsetContext = offsetRetainedContext;

/** Real residual replacements may delete an already checked call observation,
 * but cannot waive the surrounding quote's native payload proof. */
export function rebaseContext<T extends ContextBoundary>(
  boundary: T,
  edits: readonly CaptureEdit[],
  preserveEqual = false,
): T | undefined {
  let current = boundary;
  let delta = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    const e = offsetRange(edit, delta);
    const change = e.text.length - (e.end - e.start);
    delta += change;
    if (e.end <= current.whole.start) {
      current = offsetContext(current, change);
    } else if (e.start < current.whole.end) {
      if (
        e.start <= current.whole.start &&
        e.end >= current.whole.end &&
        !(preserveEqual && e.start === current.raw.start && e.end === current.raw.end)
      ) {
        return;
      }
      if (e.start < current.raw.start || e.end > current.raw.end) {
        throw new Error(`${boundary.meta.at}: an edit crossed a native quote context boundary`);
      }
      const raw = { start: current.raw.start, end: current.raw.end + change };
      const shiftType = (range?: ContextTypeRange) => range && offsetRange(range, change);
      current = {
        ...current,
        start: raw.start,
        end: raw.end,
        raw,
        whole: { ...current.whole, end: current.whole.end + change },
        C: shiftType(current.C),
        I: shiftType(current.I),
        observed: current.observed.flatMap((o) => {
          if (o.offset >= e.start && o.offset < e.end) {
            return [];
          }
          return [{ ...o, offset: o.offset >= e.end ? o.offset + change : o.offset }];
        }),
      };
    }
  }
  return current;
}

function expressionAt(source: ast.SourceFile, range: Range): ast.Expression | undefined {
  const start = ast.skipTrivia(source.text, range.start);
  for (
    let node: ast.Node | undefined = ast.getTokenAtPosition(source, start);
    node;
    node = node.parent
  ) {
    if (node.getStart() > start || node.end > range.end) {
      continue;
    }
    if (
      node.getStart() === start &&
      ast.isExpression(node) &&
      ast.skipTrivia(source.text.slice(0, range.end), node.end) === range.end
    ) {
      return node;
    }
  }
}

/** Driver-owned direct-never erasure may remove transparent grouping/trivia
 * around exactly this checked call. Rebase the marker to that actual native
 * expression before erasure instead of discarding its obligation. */
export function trimNeverContext(
  context: CheckedContext,
  source: ast.SourceFile,
  operand: ast.CallExpression,
): CheckedContext {
  if (context.mode !== "bare") {
    return context;
  }
  const raw = expressionAt(source, context.raw);
  const whole = expressionAt(source, context.whole);
  if (!raw || !whole || unwrap(raw) !== operand || unwrap(whole) !== operand) {
    return context;
  }
  const range = { start: operand.getStart(), end: operand.end };
  if (context.observed.some((o) => o.offset < range.start || o.offset >= range.end)) {
    throw new Error(`${context.meta.at}: direct never erasure crossed a native observation`);
  }
  return { ...context, ...range, raw: range, whole: range };
}

function typeAt(source: ast.SourceFile, range: Range) {
  for (
    let node: ast.Node | undefined = ast.getTokenAtPosition(source, range.start);
    node;
    node = node.parent
  ) {
    if (node.getStart() === range.start && node.end === range.end && ast.isTypeNode(node)) {
      return node;
    }
  }
}

/** Native diagnostics from private candidate bytes have no honest emitted
 * source coordinate. Keep the actual TS code and native message; the caller's
 * and enclosing authored quote's genuine locations are reported separately. */
export function privateContextDiagnostics(errors: readonly Diagnostic[], program: Program): string {
  return formatDiagnostics(
    errors.map((diagnostic) => ({
      ...diagnostic,
      fileName: undefined,
      startPosition: undefined,
    })),
    program,
  ).trim();
}

function failed(context: ContextBoundary, reason: string): never {
  throw new Error(
    `${context.meta.at}: Cannot preserve the quote's native construction context: ${reason}`,
  );
}

interface PeerType {
  readonly at: number;
  readonly offset: number;
  readonly key: string;
  readonly recipe: ReturnType<typeof renderContextRecipe>;
}
interface PeerContext {
  readonly boundary: CheckedContext;
  readonly I?: PeerType;
  readonly C?: PeerType;
  readonly observations: readonly (readonly PeerType[])[];
}

/** Bind all witnesses in genuine native statement-list scopes. A peer's type
 * syntax and its raw expression live in one checker; the latter has never
 * been re-inferred in a fabricated wrapper. */
export function verifyQuoteContexts(
  source: ast.SourceFile,
  contexts: readonly CheckedContext[],
  open: (text: string) => Snapshot,
  origin: Origin,
  select: ProjectSelector,
): CheckedContext[] {
  if (!contexts.length) {
    return [];
  }
  const insertions = new Map<number, string>();
  // An escaped user identifier has a native decoded binding even when its
  // printed spelling does not occur verbatim in source.text. Reserve all
  // native identifiers (including unresolved names), rather than accidentally
  // introducing a witness which shadows or heals one.
  const reserved = new Set(nativeIdentifierNames(source));
  let serial = 0;
  const peers: PeerContext[] = [];
  for (const context of contexts) {
    const { meta, slots } = context;
    if (meta.unavailable || (!meta.I && !meta.rootOnly)) {
      failed(context, meta.unavailable ?? "missing inferred payload");
    }
    const raw = expressionAt(source, context.raw);
    if (meta.I?.bindings.some((b) => b.runtime) && context.mode !== "bare") {
      failed(context, "a runtime type witness is private to the native peer");
    }
    if (meta.rootOnly) {
      const operand = raw && unwrap(raw);
      const returned = origin.returnedOperand && unwrap(origin.returnedOperand);
      if (
        !operand ||
        context.mode !== "bare" ||
        !meta.C ||
        (origin.original && returned !== operand)
      ) {
        failed(context, "an unnameable native class must be the original returned quote");
      }
      if (
        meta.rootOnly === "instance" &&
        !context.observed.some(
          ({ observation, offset }) =>
            observation.kind === "new" &&
            observation.classConstruction &&
            offset === operand.getStart(),
        )
      ) {
        failed(context, "missing the direct native constructor selection");
      }
    }
    const at = raw && contextPeerInsertion(raw);
    if (at === undefined) {
      failed(context, "no native lexical statement-list scope");
    }
    const ownerNames = new Map<number, string>();
    for (const { offset, observation } of context.observed) {
      if (observation.kind !== "owner") {
        continue;
      }
      const owner = contextOwnerAt(source, offset);
      if (!owner || observation.owner === undefined || ownerNames.has(observation.owner)) {
        failed(context, "missing quote-local native declaration owner");
      }
      ownerNames.set(observation.owner, owner.text);
    }
    const append = (recipe: ContextRecipe, key: string, point = at): PeerType => {
      const rendered = renderContextRecipe(recipe, slots, ownerNames, (value) => {
        const field = raw && runtimeField(raw, value.property, "rendered");
        return field &&
          context.runtimeValues?.some(
            (v) => v.name === field.text && sameRuntimeValue(v.ref, value.ref),
          )
          ? field.text
          : undefined;
      });
      let name: string;
      do {
        name = `$mprog$contextPeer${++serial}`;
      } while (reserved.has(name) || source.text.includes(name));
      reserved.add(name);
      const prior = insertions.get(point) ?? "";
      const head = `\nlet ${name}!: `;
      const offset = prior.length + head.length;
      insertions.set(point, `${prior}${head}${rendered.text}; void ${name};\n`);
      return { at: point, offset, key, recipe: rendered };
    };
    peers.push({
      boundary: context,
      I: meta.I && append(meta.I, "I"),
      C: meta.C && append(meta.C, "C"),
      observations: context.observed.map(({ observation, offset }) => {
        const node = contextObservationNode(source, offset, observation.kind);
        const point = node && contextPeerInsertion(node);
        if (point === undefined) {
          failed(context, "missing native observation lexical scope");
        }
        return (observation.recipes ?? failed(context, "missing native observation recipe")).map(
          (recipe, index) =>
            append(
              recipe,
              `observation:${observation.chunk}:${observation.offset}:${observation.kind}:${index}`,
              point,
            ),
        );
      }),
    });
  }

  const ordered = [...insertions].sort(([a], [b]) => a - b);
  const text = unsuppressedText(source) ?? source.text;
  let cursor = 0;
  let overlay = "";
  for (const [at, insert] of ordered) {
    overlay += text.slice(cursor, at) + insert;
    cursor = at;
  }
  overlay += text.slice(cursor);
  const move = (position: number, end = false) =>
    position +
    ordered.reduce(
      (sum, [at, insertion]) =>
        sum + ((end ? at < position : at <= position) ? insertion.length : 0),
      0,
    );
  const moved = <T extends Range>(range: T): T => ({
    ...range,
    start: move(range.start),
    end: move(range.end, true),
  });
  // Peers use positions relative to their insertion, including previous
  // siblings at that point; never mistake one for a position in authored text.
  const peerStart = new Map(ordered.map(([at]) => [at, move(at, true)]));
  using snapshot = open(overlay);
  const project = select(snapshot);
  const { checker, program } = project;
  const verifyAmbientRoot = origin.ambient && ambientRootVerifier(origin.ambient, project);
  const file = requireSourceFile(program, source.fileName);
  const errors = [
    ...program.getGlobalDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getSyntacticDiagnostics([source.fileName]),
    ...program.getSemanticDiagnostics([source.fileName]),
  ];
  const peerRanges = ordered.map(([at, insert]) => ({
    start: move(at, true),
    end: move(at, true) + insert.length,
  }));
  const inverseAnchor: DeclarationAnchor = (node, position = node.getStart()) => {
    if (node.getSourceFile() !== file) {
      return origin.anchor(node, position);
    }
    let original = position;
    for (const range of peerRanges) {
      if (range.start <= position && position < range.end) {
        return;
      }
      if (range.end <= position) {
        original -= range.end - range.start;
      }
    }
    return origin.anchor(node, original);
  };
  /** Only the initial checked invocation can authorize a different return.
   * A retained occurrence carries the original declaration and result facts
   * through every subsequent edit, independently of its new macro parent. */
  function authorize(
    call: ast.CallExpression,
    formal: CapturedFormal,
    expected: Type,
    receipts: Map<string, CapturedExpression>,
    id: string,
  ): boolean {
    const receipt = receipts.get(id);
    const invocation = origin.invocation;
    const original = origin.original && callAt(file, moved(origin.original));
    const arg = original?.arguments[formal.index];
    const signature = original && checker.getResolvedSignature(original);
    const callee = checker.getTypeAtLocation(call.expression);
    // Only traverse grouping and the driver's own inline A boundary.
    // A receiver, detached member or fabricated wrapper has no right
    // to use a different callable's checked signature.
    const target = unwrap(call.expression);
    const value = ast.isAsExpression(target) ? unwrap(target.expression) : target;
    if (ast.isAsExpression(target) && ast.isIdentifier(value)) {
      return false;
    }
    if (
      !ast.isIdentifier(value) &&
      !ast.isArrowFunction(value) &&
      !ast.isFunctionExpression(value)
    ) {
      return false;
    }
    const rawType = checker.getTypeAtLocation(value);
    if (
      !concreteSignature(checker, rawType) ||
      !retainsCallableIdentity(checker, rawType, callee, call)
    ) {
      return false;
    }
    if (receipt) {
      return (
        !origin.original &&
        origin.ledger.verifyPeer(
          { start: value.getStart(), end: value.end, capture: receipt },
          file,
          checker,
          inverseAnchor,
        )
      );
    }
    if (
      !invocation ||
      !original ||
      !origin.original ||
      !arg ||
      !signature ||
      checker.isUnknownSignature(signature) ||
      formal.file !== invocation.module ||
      formal.name !== invocation.name
    ) {
      return false;
    }
    const originalType = checker.getTypeAtLocation(arg);
    const parameter = checker.getParameterType(signature, formal.index);
    if (
      !concreteSignature(checker, originalType) ||
      !concreteSignature(checker, parameter) ||
      !checker.isTypeAssignableTo(originalType, parameter) ||
      !retainsCallableIdentity(checker, parameter, expected, original) ||
      !retainsCallableIdentity(checker, originalType, rawType, original)
    ) {
      return false;
    }
    const start = invocation.start + arg.getStart() - original.getStart();
    const end = start + arg.end - arg.getStart();
    const actual = invocation.occurrences.find((o) => {
      const range = moved(o);
      const expr =
        range.start <= value.getStart() && range.end >= value.end && expressionAt(file, range);
      return expr && unwrap(expr) === value;
    });
    if (
      !actual ||
      (ast.isAsExpression(target) && !actual.capture.inlineCallable?.recipe) ||
      !origin.ledger.matchesOriginal(actual.capture, invocation.file, start, end)
    ) {
      return false;
    }
    const capture = origin.ledger.capturePeer(value, checker, inverseAnchor, true);
    if (!capture) {
      return false;
    }
    receipts.set(id, capture);
    return true;
  }

  const verified: CheckedContext[] = [];
  for (const peer of peers) {
    const { boundary } = peer;
    const receipts = new Map(boundary.receipts);
    const rawRange = moved(boundary.raw);
    const wholeRange = moved(boundary.whole);
    const invalid = errors.filter(
      (d) =>
        !d.fileName ||
        (d.fileName === source.fileName &&
          ((wholeRange.start <= d.pos && d.pos < wholeRange.end) ||
            peerRanges.some((r) => r.start <= d.pos && d.pos < r.end))),
    );
    if (invalid.length) {
      failed(boundary, privateContextDiagnostics(invalid, program));
    }
    const raw = expressionAt(file, rawRange);
    const whole = expressionAt(file, wholeRange);
    if (!raw || !whole) {
      failed(boundary, "missing native raw operand or outward expression");
    }
    const owners = new Map<number, ast.Identifier>();
    for (const { offset, observation } of boundary.observed) {
      if (observation.kind === "owner") {
        const node = contextOwnerAt(file, move(offset));
        if (!node || observation.owner === undefined || owners.has(observation.owner)) {
          failed(boundary, "quote-local declaration ownership changed");
        }
        owners.set(observation.owner, node);
      }
    }
    const bind = ({ at, offset, key, recipe }: PeerType) => {
      const base = peerStart.get(at);
      if (base === undefined) {
        failed(boundary, "missing native peer scope");
      }
      const start = base + offset;
      const node = typeAt(file, { start, end: start + recipe.text.length });
      if (
        !node ||
        !verifyContextBindings(checker, program, node, recipe.bindings, owners, {
          ambientRoot: verifyAmbientRoot,
          runtime: (token, value) => callerRuntimeQuery(project, raw, token, value),
        })
      ) {
        failed(boundary, "a witness changed its native declaration bindings");
      }
      for (const occurrence of recipe.occurrences) {
        if (
          !origin.ledger.verifyPeer(offsetRange(occurrence, start), file, checker, (declaration) =>
            inverseAnchor(declaration),
          )
        ) {
          failed(boundary, "a captured caller type changed its native declaration bindings");
        }
      }
      // An inline caller can outlive the application which captured it.
      // Authenticate its original type receipt even when this is now a
      // retained quote; replay's arguments are not a witness for capture.
      const uses: TypeOccurrence[] = recipe.types
        .filter((use) => origin.original || "argument" in use.origin)
        .map((use) => offsetRange(use, start));
      if (uses.length) {
        verifyTypeOccurrences(
          checker,
          file,
          origin.original && moved(origin.original),
          uses,
          () => boundary.meta.at,
          inverseAnchor,
          origin.ledger,
        );
      }
      // Native printer-produced slot spellings also need a durable native
      // binding receipt. Later revisions no longer retain the original call.
      for (const [i, use] of recipe.types.entries()) {
        if (!("slot" in use.origin) || use.authored) {
          continue;
        }
        const range = offsetRange(use, start);
        const id = `${key}:${i}`;
        const retained = receipts.get(id);
        if (retained) {
          if (
            !origin.ledger.verifyPeer({ ...range, capture: retained }, file, checker, inverseAnchor)
          ) {
            failed(boundary, "a native inferred slot changed its declaration bindings");
          }
        } else {
          const type = typeAt(file, range);
          const capture =
            origin.original && type && origin.ledger.capturePeer(type, checker, inverseAnchor);
          if (!capture) {
            failed(boundary, "missing enduring native slot binding evidence");
          }
          receipts.set(id, capture);
        }
      }
      return node;
    };
    const actual = checker.getTypeAtLocation(raw);
    const outward = checker.getTypeAtLocation(whole);
    const I = peer.I && bind(peer.I);
    const C = peer.C && bind(peer.C);
    if (I) {
      // A splice may legitimately produce a narrower data value than its
      // author-side hole type. Native assignability is directional at the raw
      // operand. The outward I and all observed selections must remain exact.
      const wanted = checker.getTypeFromTypeNode(I);
      // Ordinary quote literals may participate in the result ABI's existing
      // widening proof. A typed data splice, by contrast, already has its
      // native bridge's literal freshness, which can change a later let or
      // overload selection even when the regular literal is identical.
      let dataIdentity = true;
      if (boundary.meta.contextTarget === "data") {
        dataIdentity = boundary.meta.dataFresh === false && !wanted.isLiteralType();
        if (wanted.isLiteralType() && outward.isLiteralType()) {
          const regular = wanted.getRegularType() ?? wanted;
          const rebound = outward.getRegularType() ?? outward;
          // The native AST type query may expose the regular identity of
          // literal syntax even when the surrounding declaration widens it.
          // A regular data-hole witness needs the real erased native type
          // boundary: bare literal bytes alone cannot attest its regularity.
          // For genuinely fresh payloads keep the bare expression.
          dataIdentity =
            regular.id === rebound.id &&
            (boundary.meta.dataFresh
              ? boundary.mode === "bare" && outward.id !== rebound.id
              : boundary.meta.dataFresh === false &&
                boundary.mode !== "bare" &&
                outward.id === rebound.id);
        }
      }
      let outwardIdentity = retainsTypeIdentity(checker, outward, wanted, whole);
      if (boundary.meta.contextTarget === "capture") {
        const fn = unwrap(raw);
        // This marker carries only actual original caller argument evidence.
        // A synthesized receiver/reference can never earn the inline escape.
        outwardIdentity =
          (ast.isArrowFunction(fn) || ast.isFunctionExpression(fn)) &&
          (retainsCallableIdentity(checker, wanted, outward, whole) ||
            sameInferredEmptyReturn(checker, outward, wanted, whole));
      }
      if (
        actual.isErrorType() ||
        wanted.isErrorType() ||
        !checker.isTypeAssignableTo(actual, wanted) ||
        !outwardIdentity ||
        !dataIdentity
      ) {
        failed(boundary, "the raw or outward inferred payload changed");
      }
      if (C && !checker.isTypeAssignableTo(wanted, checker.getTypeFromTypeNode(C))) {
        failed(
          boundary,
          "the inferred payload is not assignable to its actual construction target",
        );
      }
    } else {
      // The author's native class has an unnameable I. It is never made
      // available to enclosing quote syntax. Only the actual public boundary
      // may consume it, with the genuine C and P proved equal in this checker.
      if (
        !C ||
        !boundary.meta.rootOnly ||
        nativeRootClass(checker, raw, actual) !== boundary.meta.rootOnly ||
        actual.isErrorType() ||
        !checker.isTypeAssignableTo(actual, checker.getTypeFromTypeNode(C))
      ) {
        failed(boundary, "the unnameable class changed its native construction");
      }
      if (origin.original) {
        const call = callAt(file, moved(origin.original));
        const signature = call && checker.getResolvedSignature(call);
        if (
          !call ||
          !signature ||
          checker.isUnknownSignature(signature) ||
          !retainsTypeIdentity(
            checker,
            checker.getReturnTypeOfSignature(signature),
            checker.getTypeFromTypeNode(C),
            call,
          )
        ) {
          failed(
            boundary,
            "the class construction target differs from the authentic public result",
          );
        }
      }
    }
    for (const [range, witness] of [
      [boundary.C, C],
      [boundary.I, I],
    ] as const) {
      if (!range) {
        continue;
      }
      const node = typeAt(file, moved(range));
      if (
        !witness ||
        !node ||
        !verifyContextBindings(checker, program, node, range.bindings, owners, {
          ambientRoot: verifyAmbientRoot,
        }) ||
        !retainsTypeIdentity(
          checker,
          checker.getTypeFromTypeNode(node),
          checker.getTypeFromTypeNode(witness),
          raw,
        )
      ) {
        failed(boundary, "the inserted type boundary changed native identity");
      }
    }
    for (const [i, observation] of boundary.observed.entries()) {
      const types = peer.observations[i].map(bind);
      const id = `callee:${observation.observation.chunk}:${observation.observation.offset}`;
      if (
        !verifyContextObservation(
          checker,
          program,
          file,
          move(observation.offset),
          observation.observation,
          types,
          owners,
          boundary.C && typeAt(file, moved(boundary.C)),
          {
            retained: receipts.has(id),
            verify: (call, formal, expected) => authorize(call, formal, expected, receipts, id),
          },
        )
      ) {
        failed(boundary, `native ${observation.observation.kind} observation changed`);
      }
    }
    verified.push({ ...boundary, receipts });
  }
  return verified;
}
