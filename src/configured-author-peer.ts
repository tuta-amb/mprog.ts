/** A sibling of the actual configured authoring snapshot. Never return a
 * Snapshot, emitter, executable host or public source map from this scope. */
import { isDeepStrictEqual } from "node:util";
import * as ts from "typescript/ast";
import {
  type Checker,
  type Diagnostic,
  flattenDiagnosticMessage,
  type Program,
  type Project,
  type Snapshot,
} from "typescript/sync";
import { authorDirectiveOffsets, checkAnnotationScopes } from "./author-peer-scope.ts";
import { insertionPlan, type PeerInsertion, sealAuthorPeer } from "./author-peer-transport.ts";
import { ambientContributors } from "./configured-ambient-profile.ts";
import { dependencies } from "./configured-condition-owner.ts";
import { type AmbientRootBinding, ambientRootBinding } from "./context-ambient-root.ts";
import type { SourceSegment } from "./mapper.ts";
import { requireSourceFile } from "./native-project.ts";

export interface NativeAuthorPeer {
  readonly source: ts.SourceFile;
  readonly checker: Checker;
  readonly program: Pick<Program, "getSourceFile" | "isSourceFileDefaultLibrary">;
  ambientRoot(n: ts.Node): AmbientRootBinding | undefined;
  diagnostics(): readonly Diagnostic[];
}

function same(actual: unknown, expected: unknown, what: string) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(`Native author peer changed ${what}`);
  }
}
function mapping(sf: ts.SourceFile): SourceSegment[] {
  return (sf.spanMap?.segments ?? []).map((s) => [
    s.virtualStart,
    s.virtualEnd - s.virtualStart,
    s.originalStart,
    s.originalEnd - s.originalStart,
    s.kind,
    s.features,
  ]);
}
function metadata(p: Project, f: ts.SourceFile) {
  return [
    f.contentMapper,
    f.canonicalSourceFileName,
    f.supplementalSourceFileNames,
    f.virtualFileName,
    f.scriptKind,
    f.isDeclarationFile,
    p.program.getSourceFileMetadata(f.fileName),
  ];
}
/** A private ordinary-source annotation may name a type through a native
 * import occurrence. It must not introduce a new selected (or physically
 * redirected) source, or retarget the actual stage's original import graph.
 * Unlike an author supplement, the edited bytes are checked directly by
 * the ordinary peer's caller. */
export function retainsOrdinaryPeerInputs(
  base: Project,
  peer: Project,
  source: ts.SourceFile,
  move: (position: number) => number,
  inserted: (start: number, end: number) => boolean,
): boolean {
  const names = new Set<string>(base.program.getSourceFileNames());
  const afterNames = peer.program.getSourceFileNames();
  const configs = base.program.getConfigFileNames();
  if (
    !base.configFileName ||
    base.program.getSourceFile(source.fileName) !== source ||
    source.contentMapper ||
    source.canonicalSourceFileName ||
    source.virtualFileName ||
    source.supplementalSourceFileNames?.length ||
    source.text !== source.originalText ||
    peer.configFileName !== base.configFileName ||
    !isDeepStrictEqual(peer.parsedCommandLine.options, base.parsedCommandLine.options) ||
    !isDeepStrictEqual(peer.program.getRootFileNames(), base.program.getRootFileNames()) ||
    !isDeepStrictEqual(peer.program.getConfigFileNames(), configs) ||
    configs.some(
      (n) =>
        peer.program.getConfigSourceFile(n)?.text !== base.program.getConfigSourceFile(n)?.text,
    ) ||
    names.size !== afterNames.length ||
    afterNames.some((n) => !names.has(n)) ||
    !isDeepStrictEqual(ambientContributors(peer), ambientContributors(base))
  ) {
    return false;
  }
  const physical = new Set<string>();
  const extra: ReturnType<typeof dependencies> = [];
  for (const name of names) {
    const f = base.program.getSourceFile(name);
    const next = peer.program.getSourceFile(name);
    if (
      !f ||
      !next ||
      f.fileName !== next.fileName ||
      f.path !== next.path ||
      !isDeepStrictEqual(metadata(base, f), metadata(peer, next))
    ) {
      return false;
    }
    const before = dependencies(base, f);
    const after = dependencies(peer, next);
    for (const { target, checked } of before) {
      if (target && checked) {
        physical.add(JSON.stringify([target, checked]));
      }
    }
    if (f !== source) {
      if (
        f.text !== next.text ||
        f.originalText !== next.originalText ||
        !isDeepStrictEqual(mapping(f), mapping(next)) ||
        !isDeepStrictEqual(before, after)
      ) {
        return false;
      }
      continue;
    }
    if (next.text !== next.originalText) {
      return false;
    }
    const retained = new Set<(typeof after)[number]>();
    for (const edge of before) {
      const actual = after.find(
        (e) => !retained.has(e) && e.offset === move(edge.offset) && e.identity === edge.identity,
      );
      if (!actual) {
        return false;
      }
      retained.add(actual);
    }
    for (const e of after) {
      if (retained.has(e)) {
        continue;
      }
      const spec = next.imports.find((n) => n.getStart() === e.offset);
      const literal = spec?.parent;
      if (
        !spec ||
        !(ts.isStringLiteral(spec) || ts.isNoSubstitutionTemplateLiteral(spec)) ||
        !literal ||
        !ts.isLiteralTypeNode(literal) ||
        literal.literal !== spec ||
        !ts.isImportTypeNode(literal.parent) ||
        literal.parent.argument !== literal ||
        !inserted(literal.parent.getStart(), literal.parent.end)
      ) {
        return false;
      }
      extra.push(e);
    }
  }
  return extra.every(
    (e) =>
      !!e.checked &&
      !!e.target &&
      names.has(e.checked) &&
      (e.target === e.checked || physical.has(JSON.stringify([e.target, e.checked]))),
  );
}

function verifyGraph(
  base: Project,
  peer: Project,
  canonical: ts.SourceFile,
  impl: ts.SourceFile,
  overlay: string,
  plan: Pick<ReturnType<typeof insertionPlan>, "text" | "move" | "mappings">,
) {
  same(peer.configFileName, base.configFileName, "selected config");
  same(peer.parsedCommandLine.options, base.parsedCommandLine.options, "compiler options");
  same(
    peer.program.getConfigFileNames(),
    base.program.getConfigFileNames(),
    "inherited config membership",
  );
  for (const name of base.program.getConfigFileNames()) {
    same(
      peer.program.getConfigSourceFile(name)?.text,
      base.program.getConfigSourceFile(name)?.text,
      "inherited config text",
    );
  }
  same(peer.program.getRootFileNames(), base.program.getRootFileNames(), "root membership");
  same(peer.program.getSourceFileNames(), base.program.getSourceFileNames(), "source membership");
  same(ambientContributors(peer), ambientContributors(base), "ambient contributors");
  for (const name of base.program.getSourceFileNames()) {
    const f = requireSourceFile(base.program, name);
    const next = requireSourceFile(peer.program, name);
    same(metadata(peer, next), metadata(base, f), "native source ownership");
    const modified = f === canonical || f === impl;
    same(next.originalText, modified ? overlay : f.originalText, "original source revision");
    same(next.text, f === impl ? plan.text : f.text, "checked source projection");
    if (modified || f.spanMap || next.spanMap) {
      same(
        mapping(next),
        f === impl ? plan.mappings(mapping(f)) : mapping(f),
        "native source mappings",
      );
    }
    // Both the resolver's physical selection and the checker's actual source
    // must survive. The supplement's existing import positions can move.
    const before = dependencies(base, f);
    same(
      dependencies(peer, next),
      f === impl ? before.map((e) => ({ ...e, offset: plan.move(e.offset) })) : before,
      "resolved import owners",
    );
  }
}
function diagnostics(p: Project) {
  return [
    ...p.program.getGlobalDiagnostics(),
    ...p.program.getSyntacticDiagnostics(),
    ...p.program.getSemanticDiagnostics(),
  ];
}
/** Require one exact, reversible UTF-16 origin. Alias and overlapping
 * mappings cannot authorize an edit or identify an authored diagnostic. */
export function verbatimAuthorOffset(
  impl: Pick<ts.SourceFile, "text" | "originalText" | "spanMap">,
  pos: number,
  from: "original" | "virtual",
) {
  const fromOriginal = from === "original";
  const segments = impl.spanMap?.segments ?? [];
  const matches = segments.filter((s) =>
    fromOriginal
      ? s.originalStart <= pos && pos < s.originalEnd
      : s.virtualStart <= pos && pos < s.virtualEnd,
  );
  const [s] = matches;
  if (
    matches.length !== 1 ||
    s.kind !== ts.SpanMapKind.Verbatim ||
    s.virtualEnd - s.virtualStart !== s.originalEnd - s.originalStart
  ) {
    throw new Error("Missing or ambiguous verbatim author mapping");
  }
  const offset = pos - (fromOriginal ? s.originalStart : s.virtualStart);
  const v = s.virtualStart + offset;
  const o = s.originalStart + offset;
  if (
    impl.text[v] === undefined ||
    impl.text[v] !== impl.originalText[o] ||
    segments.some(
      (other) =>
        other !== s &&
        (fromOriginal
          ? other.virtualStart <= v && v < other.virtualEnd
          : other.originalStart <= o && o < other.originalEnd),
    )
  ) {
    throw new Error("Inexact or ambiguous verbatim author mapping");
  }
  return { v, o };
}
export function authorPeers(
  base: Project,
  key: Buffer | undefined,
  revise: (file: string, overlay: string) => Snapshot,
  select: (s: Snapshot) => Project,
) {
  let originalDiagnostics: readonly Diagnostic[] | undefined;
  function selected(impl: ts.SourceFile) {
    if (!key) {
      throw new Error("Author peers are not enabled in this native session");
    }
    const name = impl.canonicalSourceFileName;
    const c = name ? base.program.getSourceFile(name) : undefined;
    if (
      !base.configFileName ||
      !c?.contentMapper?.startsWith("mprog.ts@") ||
      c.supplementalSourceFileNames?.length !== 1 ||
      c.supplementalSourceFileNames[0] !== impl.fileName ||
      base.program.getSourceFile(impl.fileName) !== impl ||
      impl.originalText !== c.originalText
    ) {
      throw new Error("An author peer needs the selected native mapper supplement");
    }
    originalDiagnostics ??= diagnostics(base);
    const local = (d: Diagnostic) => d.fileName === impl.fileName || d.fileName === c.fileName;
    const preexisting = originalDiagnostics.find(local);
    if (preexisting) {
      throw new Error(`The original author supplement has native diagnostic TS${preexisting.code}`);
    }
    return { c, key, config: base.configFileName, local, originalDiagnostics };
  }
  function withAuthorPeer<T>(
    impl: ts.SourceFile,
    edits: readonly PeerInsertion[],
    inspect: (p: NativeAuthorPeer) => T,
  ): T {
    const { c, key, config, local, originalDiagnostics } = selected(impl);
    const plan = insertionPlan(impl.text, edits);
    const overlay = sealAuthorPeer(
      key,
      { config, file: c.fileName, supplement: impl.fileName },
      c.originalText,
      c.text,
      impl.text,
      edits,
    );
    using snapshot = revise(c.fileName, overlay);
    const peer = select(snapshot);
    verifyGraph(base, peer, c, impl, overlay, plan);
    const sf = requireSourceFile(peer.program, impl.fileName);
    checkAnnotationScopes(base, peer, impl, sf, plan);
    const now = diagnostics(peer);
    const checked = now.filter(local);
    // Pinned TS reports an unmapped supplemental diagnostic under the
    // canonical file name but keeps virtual coordinates, decorating it with
    // native TS18074. Never treat an ordinary original offset that happens
    // to fall inside a virtual insertion as its annotation's diagnostic.
    for (const d of checked) {
      const virtual = d.fileName === sf.fileName || d.messageChain?.some((m) => m.code === 18074);
      if (
        !virtual ||
        !plan.rows.some((r) => r.start <= d.pos && d.pos < r.end && d.end <= r.end) ||
        !isDeepStrictEqual(d.startPosition, sf.getLineAndCharacterOfPosition(d.pos)) ||
        !isDeepStrictEqual(d.endPosition, sf.getLineAndCharacterOfPosition(d.end))
      ) {
        throw new Error("A native author peer changed diagnostics outside its annotations");
      }
    }
    same(
      now.filter((d) => !local(d)),
      originalDiagnostics.filter((d) => !local(d)),
      "unrelated native diagnostics",
    );
    return inspect({
      source: sf,
      checker: peer.checker,
      program: {
        getSourceFile: peer.program.getSourceFile,
        isSourceFileDefaultLibrary: peer.program.isSourceFileDefaultLibrary,
      },
      ambientRoot: (node) => ambientRootBinding(peer, node),
      diagnostics: () => checked,
    });
  }

  // No proof envelope or caller-provided replacement. Reproject the original
  // through the ordinary native mapper and return only authored diagnostics.
  function recoverAuthorDiagnostics(impl: ts.SourceFile) {
    const { c, local, originalDiagnostics } = selected(impl);
    const offsets = authorDirectiveOffsets(impl);
    if (!offsets.length) {
      return [];
    }
    const original = c.originalText.split("");
    const cleaned = impl.text.split("");
    for (const at of offsets) {
      const { v, o } = verbatimAuthorOffset(impl, at, "virtual");
      if (original[o] !== "@" || cleaned[v] !== "@") {
        throw new Error("Inexact author directive origin");
      }
      original[o] = " ";
      cleaned[v] = " ";
    }
    const overlay = original.join("");
    using snapshot = revise(c.fileName, overlay);
    const peer = select(snapshot);
    verifyGraph(base, peer, c, impl, overlay, {
      text: cleaned.join(""),
      mappings: (m) => [...m],
      move: (n) => n,
    });
    const now = diagnostics(peer);
    same(
      now.filter((d) => !local(d)),
      originalDiagnostics.filter((d) => !local(d)),
      "unrelated native diagnostics",
    );
    return now.filter(local).map((d) => {
      // TS18074 denotes an unmapped virtual diagnostic even when its file
      // name is canonical. It cannot be interpreted as an authored offset.
      if (d.messageChain?.some((m) => m.code === 18074)) {
        throw new Error("Unmapped author diagnostic");
      }
      const { o } = verbatimAuthorOffset(
        impl,
        d.pos,
        d.fileName === c.fileName ? "original" : "virtual",
      );
      return { pos: o, code: d.code, message: flattenDiagnosticMessage(d, "\n") };
    });
  }
  return { withAuthorPeer, recoverAuthorDiagnostics };
}
