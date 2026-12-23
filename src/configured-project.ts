import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import * as ts from "typescript/ast";
import { toRootedDirectoryPath, toRootedFilePath } from "typescript/path";
import type { EmitOutput, Project } from "typescript/sync";
import { verifyStandaloneDeclarations } from "./configured-declarations.ts";
import { type HostExecutableEvidence, verifyHostObservations } from "./configured-host-loader.ts";
import {
  type ConfiguredSession,
  reportDiagnostics as diagnostics,
  isMacroSource as macro,
  isMarked as marked,
  openConfiguredProject,
  resolveMacroImport,
  sameFile,
  sourceLocation,
} from "./configured-native.ts";
import {
  conditionalImport,
  cutImports,
  type EdgeCut,
  mappedTypeOwner,
  verifyApplicationEdges,
  verifyPublicConditionalUses,
} from "./configured-ordinary.ts";
import type { RuntimeEdge, RuntimeProof } from "./configured-runtime.ts";
import { checkProjectOutputRoot, readProjectOwnership } from "./project-ownership.ts";

interface Request {
  readonly config: string;
  readonly entry?: string;
  readonly build: boolean;
  readonly removedPaths: readonly string[];
}
export interface ConfiguredPlan {
  readonly kind: "ready";
  readonly files: ReadonlyMap<string, string>;
  readonly inputs: ReadonlySet<string>;
  readonly revision: string;
  readonly outDir: string | undefined;
  readonly declarationOnly: boolean;
  readonly noEmit: boolean;
  readonly expanded: string | undefined;
}

function checkStructure(p: Project): void {
  const program = p.program;
  diagnostics(
    [
      ...p.parsedCommandLine.errors,
      ...program.getConfigFileParsingDiagnostics(),
      ...program.getProgramDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(),
    ],
    program,
  );
}

function checkTypes(p: Project, deferredApplications?: ReadonlySet<string>): void {
  const ds = [...p.program.getSemanticDiagnostics(), ...p.program.getDeclarationDiagnostics()];
  // Exactly the editable caller files are checked by the real demand loop after
  // it has inserted native assertion-factory annotations. No diagnostic is
  // suppressed in that checked view; external declarations and macro bodies
  // cannot get an exemption from being inspected during admission.
  diagnostics(
    deferredApplications
      ? ds.filter(
          (d) =>
            !d.fileName ||
            !deferredApplications.has(p.program.getSourceFile(d.fileName)?.fileName ?? d.fileName),
        )
      : ds,
    p.program,
  );
}
function checkProject(p: Project): void {
  checkStructure(p);
  checkTypes(p);
}

function source(p: Project, path: string): ts.SourceFile {
  const sf = p.program.getSourceFile(path);
  if (!sf) {
    throw new Error(`TypeScript did not load a member of the selected project: ${path}`);
  }
  return sf;
}

function moduleName(n: ts.Node): n is ts.StringLiteralLikeNode {
  return ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
}

function dependencies(p: Project, sf: ts.SourceFile) {
  const edges: { offset: number; identity: string }[] = [];
  const add = (offset: number, name: string, resolution: unknown, target: string | undefined) => {
    // A package ID may redirect the checker even when the resolver's physical path
    // is unchanged. Comparing only one of these can certify the wrong declaration.
    const checked = target && p.program.getSourceFile(target)?.fileName;
    edges.push({ offset, identity: JSON.stringify([name, resolution, checked]) });
  };
  for (const spec of sf.imports) {
    if (moduleName(spec)) {
      const target = p.program.getResolvedModuleFromModuleSpecifier(spec);
      add(spec.getStart(), spec.text, target, target?.resolvedFileName);
    }
  }
  for (const directive of sf.typeReferenceDirectives) {
    const target = p.program.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective(
      directive,
      sf.fileName,
    );
    add(directive.pos, directive.fileName, target, target?.resolvedFileName);
  }
  for (const ref of sf.referencedFiles) {
    const target = toRootedFilePath(
      ref.fileName,
      toRootedDirectoryPath(dirname(sf.fileName), undefined),
    );
    add(ref.pos, ref.fileName, target, target);
  }
  return edges;
}

/** Compare native ownership, resolved edges and ambient contributions on either
 * side of a discovery-only cut. Byte-identical public types do not suffice. */
function verifyCuts(all: Project, app: Project, cuts?: ReadonlyMap<string, EdgeCut>): void {
  const original = new Set(all.program.getSourceFileNames());
  const retained = new Set(app.program.getSourceFileNames());
  for (const n of retained) {
    if (!original.has(n)) {
      continue;
    }
    const before = source(all, n);
    const after = source(app, n);
    const cut = cuts?.get(n);
    if (
      (cut?.source ?? before.originalText) !== after.originalText ||
      !sameFile(before.fileName, after.fileName) ||
      JSON.stringify(all.program.getSourceFileMetadata(n)) !==
        JSON.stringify(app.program.getSourceFileMetadata(n))
    ) {
      throw new Error(
        `${n}: a retained source changed identity while cutting build-only dependencies.`,
      );
    }
    const edges = dependencies(all, before).filter((edge) => !cut?.removed.has(edge.offset));
    const current = dependencies(app, after);
    const changed = edges.find((edge, i) => edge.identity !== current[i]?.identity);
    if (changed || edges.length !== current.length) {
      throw sourceLocation(
        before,
        changed?.offset ?? 0,
        "The physical declaration bound to an application dependency changed after excluding build-only modules. Use a distinct package identity for different definitions.",
      );
    }
  }
  function ambientOrder(p: Project, names: ReadonlySet<ts.RootedFilePath>) {
    return [...names].filter((n) => {
      const sf = source(p, n);
      return (
        !sf.canonicalSourceFileName &&
        !macro(sf) &&
        (sf.moduleAugmentations.length ||
          sf.ambientModuleNames.length ||
          (!sf.externalModuleIndicator && !sf.commonJsModuleIndicator))
      );
    });
  }
  // Triple-slash edges are already closed by TypeScript. The relevant effect is
  // the target's contribution, not the presence of a reference in a dropped
  // bridge. Keeping the same augmentation as an ordinary root is a valid repair.
  const before = ambientOrder(all, original);
  const after = ambientOrder(app, retained);
  const prior = new Set(before);
  const next = new Set(after);
  const difference = before.find((n) => !next.has(n)) ?? after.find((n) => !prior.has(n));
  if (difference) {
    throw new Error(
      `${difference}: build-only ambient declarations or references could change the application graph. Include the contribution as an application root or import.`,
    );
  }
  if (before.some((file, index) => file !== after[index])) {
    throw new Error(
      "Cutting build-only dependencies would reorder native ambient declarations, potentially changing overloads.",
    );
  }
}

/** Cut only native matched declarations for discovery. The same operations
 * apply to the authoring and already-expanded views, without ever moving or
 * evaluating an unrelated implementation from a package's type condition. */
function detachedApplication(session: ConfiguredSession, from: Project, authoring: boolean) {
  const cuts = new Map<string, EdgeCut>();
  const imports = new Map<string, ts.ImportDeclaration[]>();
  const overlays: [string, string][] = [];
  for (const name of from.program.getSourceFileNames()) {
    const sf = source(from, name);
    if (
      sf.canonicalSourceFileName ||
      macro(sf) ||
      from.program.getSourceFileMetadata(name)?.isDefaultLibrary
    ) {
      continue;
    }
    const found = sf.statements
      .filter(ts.isImportDeclaration)
      .filter((stmt) => (marked(stmt) ? authoring : !!mappedTypeOwner(from, stmt.moduleSpecifier)));
    const cut = found.length ? cutImports(sf, found) : undefined;
    if (cut) {
      imports.set(name, found);
      cuts.set(name, cut);
    }
    const text = cut?.source ?? sf.originalText;
    const original = session.base.program.getSourceFile(name);
    if (cut || (original && text !== original.originalText)) {
      overlays.push([name, text]);
    }
  }
  const snapshot = session.open(overlays, "application");
  try {
    const p = session.select(snapshot);
    verifyCuts(from, p, cuts);
    verifyApplicationEdges(p);
    return { project: p, imports, [Symbol.dispose]: () => snapshot.dispose() };
  } catch (error) {
    snapshot.dispose();
    throw error;
  }
}

/** Classify only original import declarations in the native retained graph.
 * An unrelated marked import inside an ordinary package's private type-side
 * implementation is neither an application edge nor a request to prepare it. */
function retainedImports(
  from: Project,
  detached: ReturnType<typeof detachedApplication>,
  include?: (sf: ts.SourceFile) => void,
): RuntimeEdge[] {
  const conditional: RuntimeEdge[] = [];
  const ordinary = detached.project.program
    .getSourceFileNames()
    .filter((name) => !detached.project.program.getSourceFileMetadata(name)?.isDefaultLibrary);
  for (const name of ordinary) {
    for (const stmt of detached.imports.get(name) ?? []) {
      if (marked(stmt)) {
        if (!include) {
          throw new Error(`${name}: unexpected surviving marked import`);
        }
        include(resolveMacroImport(from, stmt).canonical);
      } else {
        conditional.push(...(conditionalImport(from, stmt) ?? []));
      }
    }
  }
  if (conditional.length) {
    const owners = new Set(conditional.map((e) => e.ref.target));
    for (const name of ordinary) {
      verifyPublicConditionalUses(from, source(from, name), owners);
    }
  }
  return conditional;
}

/** Ask TypeScript for the application graph, not just the initial root list.
 * The discovery-only view never supplies checked expressions or artifacts. */
export function discoverApplication(session: ConfiguredSession) {
  const native = session.base;
  const definitions = new Map<string, string>();
  const include = (sf: ts.SourceFile) => definitions.set(sf.fileName, sf.originalText);
  for (const path of native.program.getRootFileNames()) {
    const root = source(native, path);
    if (macro(root)) {
      include(root);
    }
  }
  const sources = new Map<string, string>();
  const applications = new Set<string>();
  let conditional: RuntimeEdge[] = [];
  if (session.ordinaryRoots.length) {
    using detached = detachedApplication(session, native, true);
    const app = detached.project;
    conditional = retainedImports(native, detached, include);
    for (const name of app.program.getSourceFileNames()) {
      const metadata = app.program.getSourceFileMetadata(name);
      if (metadata?.isDefaultLibrary) {
        continue;
      }
      const sf = source(native, name);
      sources.set(sf.fileName, sf.originalText);
      const editable =
        !sf.isDeclarationFile &&
        !metadata?.isFromExternalLibrary &&
        (sf.scriptKind === ts.ScriptKind.TS || sf.scriptKind === ts.ScriptKind.TSX);
      if (editable) {
        applications.add(sf.fileName);
      } else if (detached.imports.has(name)) {
        throw new Error(
          `${sf.fileName}: a mapped dependency must belong to an editable TypeScript application source.`,
        );
      }
    }
  }
  // A macro belongs to the build when it is an explicit root, a retained
  // application's marked import, or a marked dependency of such a macro.
  for (const path of definitions.keys()) {
    for (const supplemental of source(native, path).supplementalSourceFileNames ?? []) {
      for (const stmt of source(native, supplemental)
        .statements.filter(ts.isImportDeclaration)
        .filter(marked)) {
        include(resolveMacroImport(native, stmt).canonical);
      }
    }
  }
  return { sources, applications, definitions, conditional };
}

/** Match the real native emit to an independent app-only membership view,
 * with signature inputs detached. Never publish or typecheck from that cut. */
export function verifyConditionalOwners(
  session: ConfiguredSession,
  final: Project,
  emit?: EmitOutput,
): RuntimeEdge[] {
  using detached = detachedApplication(session, final, false);
  for (const [name, out] of emit?.outputFiles ?? []) {
    if (!out.sourceFileName || !detached.project.program.getSourceFile(out.sourceFileName)) {
      throw new Error(
        `${name}: native output belongs to a compile-only package dependency, not a retained application source.`,
      );
    }
  }
  return retainedImports(final, detached);
}

/** Includes every native input (not only roots), its original revision, the effective config
 * and resolutions including physical package instances, before the publication cutoff. */
export function observeConfiguredProject(p: Project) {
  const digest = createHash("sha256");
  const inputs = new Set<string>();
  const add = (part: unknown) => digest.update(`${JSON.stringify(part)}\n`);
  add(p.parsedCommandLine.options);
  add(p.program.getRootFileNames());
  for (const n of p.program.getConfigFileNames()) {
    inputs.add(n);
    add([n, p.program.getConfigSourceFile(n)?.text]);
  }
  for (const n of p.program.getSourceFileNames()) {
    const sf = source(p, n);
    if (!sf.canonicalSourceFileName && isAbsolute(n)) {
      inputs.add(n);
    }
    add([
      n,
      sf.originalText,
      sf.contentMapper,
      sf.canonicalSourceFileName,
      p.program.getSourceFileMetadata(n),
    ]);
    add(dependencies(p, sf));
  }
  return { inputs, revision: digest.digest("hex") };
}

/** Plan only. TypeScript owns config semantics, source membership, resolution and emit;
 * no filesystem output is allowed until the caller accepts the complete checked plan. */
function validateProfile(session: ConfiguredSession): void {
  const cfg = session.base.parsedCommandLine;
  if (cfg.projectReferences?.length) {
    throw new Error(`${session.config}: project references and solution builds are not supported.`);
  }
  for (const option of ["noCheck", "composite", "incremental"] as const) {
    if (cfg.options[option]) {
      throw new Error(`${session.config}: ${option} is not supported for checked macro projects.`);
    }
  }
}

/** Reopen the worker's own nonexecuting native graph and match the supervised
 * request before constructing a registry that could run authored code. */
export function checkedWorkerGraph(session: ConfiguredSession, expectedRevision: string) {
  validateProfile(session);
  checkStructure(session.base);
  const { revision } = observeConfiguredProject(session.base);
  if (revision !== expectedRevision) {
    throw new Error("The native project revision changed before the worker started; retry.");
  }
  const graph = discoverApplication(session);
  checkTypes(session.base, graph.applications);
  return { revision, graph };
}

export interface ConfiguredCandidate {
  readonly revision: string;
  readonly expanded: readonly (readonly [file: string, text: string])[];
  readonly runtimeProofs?: readonly RuntimeProof[];
  readonly hostExecutable?: HostExecutableEvidence;
}
export interface ExpansionNeeded {
  readonly inputs: ReadonlySet<string>;
  readonly outDir: string | undefined;
  readonly declarationOnly: boolean;
  readonly noEmit: boolean;
  readonly kind: "expansion";
  readonly revision: string;
}
export function planConfigured(
  r: Request,
  candidate?: ConfiguredCandidate,
): ConfiguredPlan | ExpansionNeeded {
  using session = openConfiguredProject(r.config, r.removedPaths);
  const p = session.base;
  const cfg = p.parsedCommandLine;
  validateProfile(session);
  const { outDir, noEmit = false, emitDeclarationOnly: declarationOnly = false } = cfg.options;
  if (r.build && !noEmit) {
    if (!outDir) {
      throw new Error(`${r.config}: a publishing project requires compilerOptions.outDir.`);
    }
    // Diagnose relocation or overlap before semantic work. This is read-only;
    // the supervisor independently authorizes this exact root before demand.
    checkProjectOutputRoot(readProjectOwnership(r.config), outDir, [
      ...p.program.getConfigFileNames(),
      ...p.program.getSourceFileNames().filter(isAbsolute),
    ]);
  }
  checkStructure(p);
  const roots = p.program.getRootFileNames();
  const ordinary = session.ordinaryRoots;
  const files = new Map<string, string>();
  let expanded: string | undefined;
  function planFrom(application: Project, conditionalSite?: string) {
    if (!conditionalSite) {
      verifyApplicationEdges(application);
    }
    if (r.entry !== undefined) {
      const sf = application.program.getSourceFile(r.entry);
      if (
        !sf ||
        sf.isDeclarationFile ||
        sf.canonicalSourceFileName ||
        macro(sf) ||
        !sameFile(sf.fileName, r.entry) ||
        application.program.getSourceFileMetadata(r.entry)?.isFromExternalLibrary
      ) {
        throw new Error(
          `The selected project ${r.config} does not own ${r.entry} as an application source.`,
        );
      }
      expanded = sf.originalText;
    }
    const publishing = r.build && !noEmit;
    if (!conditionalSite && !publishing) {
      return;
    }
    const emitted = application.program.emitToString();
    diagnostics(emitted.diagnostics, application.program);
    if (emitted.emitSkipped) {
      throw new Error("TypeScript skipped the configured project's emit.");
    }
    if (conditionalSite) {
      verifyConditionalOwners(session, application, emitted);
    }
    if (conditionalSite || (publishing && candidate)) {
      // A native authoring check can hide an unshipped paths alias, even if
      // no ordinary package selected a mapped type. Prove the actual public
      // declarations for every macro-affected publication, also at cutoff.
      // NoEmit, expand, and a wholly ordinary project's native emission keep
      // their existing semantics.
      verifyStandaloneDeclarations(
        application,
        emitted,
        r.removedPaths,
        conditionalSite ?? r.config,
      );
    }
    if (publishing) {
      for (const [name, product] of emitted.outputFiles) {
        files.set(name, product.text);
      }
    }
  }
  const hasMarked = (sf: ts.SourceFile) =>
    sf.statements.some((stmt) => ts.isImportDeclaration(stmt) && marked(stmt));
  const potential = p.program.getSourceFileNames().some((n) => {
    const sf = source(p, n);
    return (
      !sf.canonicalSourceFileName &&
      !p.program.getSourceFileMetadata(n)?.isDefaultLibrary &&
      (macro(sf) || hasMarked(sf))
    );
  });
  // Explicit macro libraries are checked at their declared stage even if no
  // application invokes them. Preparing a builder is never an initializer.
  const libraries = ordinary.length !== roots.length;
  const graph = (potential || libraries) && discoverApplication(session);
  const active = graph && [...graph.applications].some((n) => hasMarked(source(p, n)));
  const needsWorker = graph && (active || libraries || graph.conditional.length > 0);
  checkTypes(p, active && graph ? graph.applications : undefined);
  const observation =
    needsWorker || (r.build && !noEmit)
      ? observeConfiguredProject(p)
      : { inputs: new Set<string>(), revision: "" };
  if (candidate && candidate.revision !== observation.revision) {
    throw new Error("The original project revision changed during this expansion; retry.");
  }
  if (needsWorker && graph) {
    if (r.entry !== undefined && ![...graph.applications].some((n) => sameFile(n, r.entry ?? ""))) {
      throw new Error(
        `The selected project ${r.config} does not own ${r.entry} as an application source.`,
      );
    }
    if (
      active &&
      (cfg.options.sourceMap || cfg.options.inlineSourceMap || cfg.options.declarationMap)
    ) {
      throw new Error(
        `${r.config}: source maps for transformed macro sources are not supported yet; no files were published.`,
      );
    }
    if (!candidate) {
      return { kind: "expansion", ...observation, outDir, declarationOnly, noEmit };
    }
    const rows = new Map(candidate.expanded);
    if (
      rows.size !== candidate.expanded.length ||
      rows.size !== graph.applications.size ||
      [...graph.applications].some((n) => !rows.has(n))
    ) {
      throw new Error(
        "The checked expansion does not cover exactly the selected application sources.",
      );
    }
    // A library-only project still verifies every macro; it has no application
    // emit. Do not invent an empty tsconfig, which TypeScript reports as TS18002.
    if (ordinary.length) {
      const overlays = [...rows].filter(([n, text]) => text !== graph.sources.get(n));
      using final = session.open(overlays, "application");
      const app = session.select(final);
      checkProject(app);
      if (libraries) {
        // Both views carry exactly the same expanded application bytes. Their
        // sole difference is native removal of the explicit build-only roots.
        using all = session.open(overlays);
        verifyCuts(session.select(all), app);
      }
      planFrom(app, graph.conditional[0]?.ref.at);
    }
  } else if (candidate) {
    throw new Error("The original project no longer requires this expansion; retry.");
  } else if (ordinary.length === roots.length) {
    planFrom(p);
  } else if (ordinary.length) {
    using revised = session.open([], "application");
    const app = session.select(revised);
    checkProject(app);
    verifyCuts(p, app);
    planFrom(app);
  } else if (r.entry !== undefined) {
    throw new Error(
      `The selected project ${r.config} does not own ${r.entry} as an application source.`,
    );
  }
  if (candidate?.hostExecutable) {
    // Reopen the actual selected config in this fresh planner. No condition
    // profile supplied by the candidate itself can certify its runnable code.
    verifyHostObservations(candidate.hostExecutable, cfg.options.customConditions ?? []);
  }
  return { kind: "ready", files, ...observation, outDir, noEmit, declarationOnly, expanded };
}
