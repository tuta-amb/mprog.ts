/** A sibling of the actual configured authoring snapshot. Never return a
 * Snapshot, emitter, executable host or public source map from this scope. */
import { isDeepStrictEqual } from "node:util";
import type * as ts from "typescript/ast";
import type { Checker, Diagnostic, Program, Project, Snapshot } from "typescript/sync";
import { checkAnnotationScopes } from "./author-peer-scope.ts";
import { insertionPlan, type PeerInsertion, sealAuthorPeer } from "./author-peer-transport.ts";
import { ambientContributors } from "./configured-ambient-profile.ts";
import { dependencies } from "./configured-condition-owner.ts";
import type { SourceSegment } from "./mapper.ts";
import { requireSourceFile } from "./native-project.ts";

export interface NativeAuthorPeer {
  readonly source: ts.SourceFile;
  readonly checker: Checker;
  readonly program: Pick<Program, "getSourceFile" | "isSourceFileDefaultLibrary">;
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
function verifyGraph(
  base: Project,
  peer: Project,
  canonical: ts.SourceFile,
  impl: ts.SourceFile,
  overlay: string,
  plan: ReturnType<typeof insertionPlan>,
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
    if (modified) {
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
export function authorPeers(
  base: Project,
  key: Buffer | undefined,
  revise: (file: string, overlay: string) => Snapshot,
  select: (s: Snapshot) => Project,
) {
  let originalDiagnostics: readonly Diagnostic[] | undefined;
  return function withAuthorPeer<T>(
    impl: ts.SourceFile,
    edits: readonly PeerInsertion[],
    inspect: (p: NativeAuthorPeer) => T,
  ): T {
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
    const plan = insertionPlan(impl.text, edits);
    const overlay = sealAuthorPeer(
      key,
      { config: base.configFileName, file: c.fileName, supplement: impl.fileName },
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
      diagnostics: () => checked,
    });
  };
}
