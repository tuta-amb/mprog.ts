import { createHash } from "node:crypto";
import { dirname, relative } from "node:path";
import * as ts from "typescript/ast";
import { createFileSystemLayer } from "typescript/fs";
import { toRootedDirectoryPath, toRootedFilePath } from "typescript/path";
import {
  API,
  type Diagnostic,
  formatDiagnostics,
  type Program,
  type Project,
  type Snapshot,
  sortAndDeduplicateDiagnostics,
} from "typescript/sync";
import { projectInputMask } from "./project-input-mask.ts";

interface Request {
  readonly config: string;
  readonly entry?: string;
  readonly build: boolean;
  readonly removedPaths: readonly string[];
  readonly verifyOutputRoot?: (root: string, inputs: Iterable<string>) => void;
}
interface Plan {
  readonly files: ReadonlyMap<string, string>;
  readonly inputs: ReadonlySet<string>;
  readonly revision: string;
  readonly outDir: string | undefined;
  readonly declarationOnly: boolean;
  readonly noEmit: boolean;
  readonly expanded: string | undefined;
}

function diagnostics(ds: readonly Diagnostic[], host: Program | API): void {
  if (ds.length) {
    throw new Error(formatDiagnostics(sortAndDeduplicateDiagnostics(ds), host).trim());
  }
}

function selected(snapshot: Snapshot, config: string) {
  const p = snapshot.getConfiguredProject(config);
  if (!p) {
    throw new Error(`TypeScript did not open the selected project: ${config}`);
  }
  return p;
}

function checkProject(p: Project): void {
  const program = p.program;
  diagnostics(
    [
      ...p.parsedCommandLine.errors,
      ...program.getConfigFileParsingDiagnostics(),
      ...program.getProgramDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(),
      ...program.getSemanticDiagnostics(),
      ...program.getDeclarationDiagnostics(),
    ],
    program,
  );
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

const sameFile = (a: string, b: string) => relative(a, b) === "";

function sourceLocation(f: ts.SourceFile, offset: number, reason: string): Error {
  const pos = f.getLineAndCharacterOfPosition(offset);
  return new Error(`${f.fileName}:${pos.line + 1}:${pos.character + 1}: ${reason}`);
}

function location(node: ts.Node, reason: string): Error {
  return sourceLocation(node.getSourceFile(), node.getStart(), reason);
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

function macro(sf: ts.SourceFile): boolean {
  if (sf.canonicalSourceFileName) {
    return false;
  }
  if (!sf.fileName.endsWith(".tmacro") && !sf.contentMapper?.startsWith("mprog.ts@")) {
    if (sf.contentMapper) {
      throw new Error(`${sf.fileName}: unsupported content mapper: ${sf.contentMapper}`);
    }
    return false;
  }
  if (!sf.contentMapper?.startsWith("mprog.ts@") || !sf.supplementalSourceFileNames?.length) {
    throw new Error(`${sf.fileName}: no checked mprog.ts content mapper implementation`);
  }
  return true;
}

function marked(stmt: ts.ImportDeclaration): boolean {
  return !!stmt.attributes?.attributes.some(
    (a) => a.name.text === "type" && ts.isStringLiteral(a.value) && a.value.text === "macro",
  );
}

/** A spelling, package ID or matching body is not a checked module instance. */
function verifyApplicationEdges(p: Project): void {
  let active: ts.Node | undefined;
  let residualMacro: string | undefined;
  for (const name of p.program.getSourceFileNames()) {
    const sf = source(p, name);
    if (sf.canonicalSourceFileName || macro(sf)) {
      residualMacro ??= sf.canonicalSourceFileName ?? name;
      continue;
    }
    if (p.program.getSourceFileMetadata(name)?.isDefaultLibrary) {
      continue;
    }
    for (const spec of sf.imports) {
      if (!moduleName(spec)) {
        continue;
      }
      const stmt = spec.parent;
      const hasMarker = ts.isImportDeclaration(stmt) && marked(stmt);
      const target = p.program.getResolvedModuleFromModuleSpecifier(spec);
      const owner = target && p.program.getSourceFile(target.resolvedFileName);
      if (!hasMarker) {
        if (owner && macro(owner)) {
          const explicitlyErased =
            sf.isDeclarationFile ||
            (ts.isImportDeclaration(stmt) &&
              stmt.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) ||
            (ts.isExportDeclaration(stmt) && stmt.isTypeOnly);
          throw location(
            spec,
            explicitlyErased
              ? "This compile-only type dependency needs a verified standalone declaration before it can be published."
              : 'TypeScript selected a compile-only declaration; its executable target has not been verified in this profile. Use a marked import with { type: "macro" } only for macro expansion.',
          );
        }
        continue;
      }
      if (!target || !owner || !macro(owner)) {
        throw location(spec, "The marked import has no native-checked macro implementation.");
      }
      if (!sameFile(target.resolvedFileName, owner.fileName)) {
        throw location(
          spec,
          `TypeScript redirected a distinct physical macro instance: ${target.resolvedFileName} to ${owner.fileName}`,
        );
      }
      for (const supplemental of owner.supplementalSourceFileNames ?? []) {
        const body = source(p, supplemental);
        if (
          !body.canonicalSourceFileName ||
          !sameFile(body.canonicalSourceFileName, owner.fileName)
        ) {
          throw location(spec, "The checked macro implementation belongs to another source.");
        }
      }
      const bindings = stmt.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) {
        throw location(spec, "Use named macro imports.");
      }
      for (const binding of bindings.elements) {
        const alias = p.checker.getSymbolAtLocation(binding.name);
        const exported = alias && p.checker.getAliasedSymbol(alias);
        if (
          !exported?.declarations?.length ||
          exported.declarations.some(
            (d) => !sameFile(d.resolve()?.getSourceFile().fileName ?? "", owner.fileName),
          )
        ) {
          throw location(
            binding,
            "The marked export has no matching native declaration in the resolved macro instance.",
          );
        }
      }
      active ??= spec;
    }
  }
  if (active) {
    throw location(
      active,
      "Configured macro expansion and runtime linking are not available in this profile yet.",
    );
  }
  // Even a declaration or a triple-slash reference may reach a mapper supplement.
  // Never publish those artifacts as part of the application.
  if (residualMacro) {
    throw new Error(
      `${residualMacro}: the application graph still references compiler-owned macro output; a standalone declaration was not established.`,
    );
  }
}

/** Compare a native authoring graph with its native ordinary-root view. Dropped module
 * augmentations can change the overload of unexported code without changing .d.ts or diagnostics. */
function verifyCuts(all: Project, app: Project): void {
  const original = new Set(all.program.getSourceFileNames());
  const retained = new Set(app.program.getSourceFileNames());
  for (const n of retained) {
    if (!original.has(n)) {
      continue;
    }
    const before = source(all, n);
    const after = source(app, n);
    if (
      before.originalText !== after.originalText ||
      !sameFile(before.fileName, after.fileName) ||
      JSON.stringify(all.program.getSourceFileMetadata(n)) !==
        JSON.stringify(app.program.getSourceFileMetadata(n))
    ) {
      throw new Error(
        `${n}: a retained source changed identity while cutting build-only dependencies.`,
      );
    }
    const edges = dependencies(all, before);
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

/** Includes every native input (not only roots), its original revision, the effective config
 * and resolutions including physical package instances, before the publication cutoff. */
function observed(p: Project) {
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
    if (!sf.canonicalSourceFileName) {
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
export function planConfigured(r: Request): Plan {
  const mask = projectInputMask(r.removedPaths);
  using api = new API({ runExternalCode: true, fs: mask.fs });
  // Preliminary native parse locates configuration errors; the masked configured snapshot
  // below is authoritative for input membership, diagnostics and output metadata.
  const preliminary = api.parseConfigFile(r.config);
  using snapshot = api.createSnapshot({
    openProjects: [r.config],
    ensurePrograms: true,
    fileSystem: createFileSystemLayer([], { removedPaths: mask.forRoots(preliminary.fileNames) }),
  });
  if (!snapshot.getConfiguredProject(r.config)) {
    diagnostics(preliminary.errors, api);
  }
  const p = selected(snapshot, r.config);
  const cfg = p.parsedCommandLine;
  if (cfg.projectReferences?.length) {
    throw new Error(`${r.config}: project references and solution builds are not supported.`);
  }
  for (const option of ["noCheck", "composite", "incremental"] as const) {
    if (cfg.options[option]) {
      throw new Error(`${r.config}: ${option} is not supported for checked macro projects.`);
    }
  }
  const { outDir, noEmit = false, emitDeclarationOnly: declarationOnly = false } = cfg.options;
  if (r.build && !noEmit) {
    if (!outDir) {
      throw new Error(`${r.config}: a publishing project requires compilerOptions.outDir.`);
    }
    r.verifyOutputRoot?.(outDir, [
      ...p.program.getConfigFileNames(),
      ...p.program.getSourceFileNames(),
    ]);
  }
  checkProject(p);
  const roots = p.program.getRootFileNames();
  const ordinary = roots.filter((n) => !macro(source(p, n)));
  const files = new Map<string, string>();
  let expanded: string | undefined;
  function planFrom(application: Project) {
    verifyApplicationEdges(application);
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
    if (!r.build || noEmit) {
      return;
    }
    const emitted = application.program.emitToString();
    diagnostics(emitted.diagnostics, application.program);
    if (emitted.emitSkipped) {
      throw new Error("TypeScript skipped the configured project's emit.");
    }
    for (const [name, product] of emitted.outputFiles) {
      files.set(name, product.text);
    }
  }
  if (ordinary.length === roots.length) {
    planFrom(p);
  } else if (ordinary.length) {
    const original = p.program.getConfigSourceFile(r.config);
    if (!original) {
      throw new Error(`No native config source: ${r.config}`);
    }
    const decoded = api.parseConfigFileTextToJson(r.config, original.text);
    if (decoded.error) {
      diagnostics([decoded.error], api);
    }
    if (!decoded.config || typeof decoded.config !== "object") {
      throw new Error(`TypeScript did not return a config object: ${r.config}`);
    }
    const applicationConfig = JSON.stringify({ ...decoded.config, files: ordinary, include: [] });
    using revised = snapshot.update({
      ensurePrograms: true,
      fileSystem: createFileSystemLayer([[r.config, applicationConfig]]),
    });
    const app = selected(revised, r.config);
    checkProject(app);
    verifyCuts(p, app);
    planFrom(app);
  } else if (r.entry !== undefined) {
    throw new Error(
      `The selected project ${r.config} does not own ${r.entry} as an application source.`,
    );
  }
  const observation =
    r.build && !noEmit ? observed(p) : { inputs: new Set<string>(), revision: "" };
  return { files, ...observation, outDir, noEmit, declarationOnly, expanded };
}
