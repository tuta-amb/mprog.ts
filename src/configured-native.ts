import { relative } from "node:path";
import * as ts from "typescript/ast";
import { createFileSystemLayer } from "typescript/fs";
import {
  API,
  type Diagnostic,
  formatDiagnostics,
  type Program,
  type Project,
  type Snapshot,
  sortAndDeduplicateDiagnostics,
} from "typescript/sync";
import { launchNative, peerKey } from "./author-peer-transport.ts";
import { authorPeers } from "./configured-author-peer.ts";
import { nativeConditionOwners } from "./configured-condition-owner.ts";
import { requireSourceFile } from "./native-project.ts";
import { projectInputMask } from "./project-input-mask.ts";

export function reportDiagnostics(ds: readonly Diagnostic[], host: Program | API): void {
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

export const sameFile = (a: string, b: string) => relative(a, b) === "";

export function sourceLocation(f: ts.SourceFile, offset: number, reason: string): Error {
  const pos = f.getLineAndCharacterOfPosition(offset);
  return new Error(`${f.fileName}:${pos.line + 1}:${pos.character + 1}: ${reason}`);
}

export function location(node: ts.Node, reason: string): Error {
  return sourceLocation(node.getSourceFile(), node.getStart(), reason);
}

export function isMacroSource(sf: ts.SourceFile): boolean {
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

export function isMarked(stmt: ts.ImportDeclaration): boolean {
  return !!stmt.attributes?.attributes.some(
    (a) => a.name.text === "type" && ts.isStringLiteral(a.value) && a.value.text === "macro",
  );
}

/** Native proof for one marked declaration in this revision only. Package IDs, module
 * spellings, matching text and mapper companions are not executable identities. */
export function resolveMacroImport(p: Project, stmt: ts.ImportDeclaration) {
  const spec = stmt.moduleSpecifier;
  if (!isMarked(stmt) || !ts.isStringLiteral(spec)) {
    throw location(stmt, "Expected a marked macro import.");
  }
  const target = p.program.getResolvedModuleFromModuleSpecifier(spec);
  const canonical = target && p.program.getSourceFile(target.resolvedFileName);
  if (!target || !canonical || !isMacroSource(canonical)) {
    throw location(spec, "The marked import has no native-checked macro implementation.");
  }
  if (!sameFile(target.resolvedFileName, canonical.fileName)) {
    throw location(
      spec,
      `TypeScript redirected a distinct physical macro instance: ${target.resolvedFileName} to ${canonical.fileName}`,
    );
  }
  const supplements = canonical.supplementalSourceFileNames;
  if (supplements?.length !== 1) {
    throw location(spec, "The marked import needs exactly one checked macro implementation.");
  }
  const implementation = requireSourceFile(p.program, supplements[0]);
  if (
    !implementation.canonicalSourceFileName ||
    !sameFile(implementation.canonicalSourceFileName, canonical.fileName)
  ) {
    throw location(spec, "The checked macro implementation belongs to another source.");
  }
  const clause = stmt.importClause;
  const list = clause?.namedBindings;
  if (!clause || clause.name || clause.phaseModifier || !list || !ts.isNamedImports(list)) {
    throw location(spec, "Use named value imports for macros.");
  }
  const implemented = p.checker.getSymbolAtLocation(implementation);
  const exports = new Map(
    implemented && p.checker.getExportsOfModule(implemented).map((s) => [s.name, s]),
  );
  const bindings = list.elements.map((binding) => {
    if (binding.isTypeOnly) {
      throw location(binding, "A macro must be imported as a value.");
    }
    const localSymbol = p.checker.getSymbolAtLocation(binding.name);
    const exported = localSymbol && p.checker.getAliasedSymbol(localSymbol);
    const caller = exported?.valueDeclaration?.resolve();
    const exportName = (binding.propertyName ?? binding.name).text;
    const builder = exports.get(exportName)?.valueDeclaration?.resolve();
    if (
      !localSymbol ||
      !exported ||
      !caller ||
      !ts.isFunctionDeclaration(caller) ||
      !builder ||
      !ts.isFunctionDeclaration(builder) ||
      caller.name?.text !== exportName ||
      builder.name?.text !== exportName ||
      !sameFile(builder.getSourceFile().fileName, implementation.fileName) ||
      exported.declarations.some(
        (d) => !sameFile(d.resolve()?.getSourceFile().fileName ?? "", canonical.fileName),
      )
    ) {
      throw location(
        binding,
        "The marked export has no matching native caller and builder declarations in the resolved macro instance.",
      );
    }
    return { localSymbol, exportName, caller, builder };
  });
  return { key: canonical.fileName, canonical, implementation, bindings };
}

/** Private session for a single lexical configured project. Each revision is a sibling
 * of the same masked authoring snapshot. No generated helper paths, synthetic compiler
 * options, directory crawling or inferred project selection enter proof overlays. */
export function openConfiguredProject(
  config: string,
  removedPaths: readonly string[],
  role?: "author-peers",
) {
  using lifetime = new DisposableStack();
  const mask = projectInputMask(removedPaths);
  const key = role === "author-peers" ? peerKey() : undefined;
  const api = lifetime.use(
    launchNative(key, () => new API({ runExternalCode: true, fs: mask.fs })),
  );
  const preliminary = api.parseConfigFile(config);
  const snapshot = lifetime.use(
    api.createSnapshot({
      openProjects: [config],
      ensurePrograms: true,
      fileSystem: createFileSystemLayer([], { removedPaths: mask.forRoots(preliminary.fileNames) }),
    }),
  );
  if (!snapshot.getConfiguredProject(config)) {
    reportDiagnostics(preliminary.errors, api);
  }
  const select = (revision: Snapshot) => selected(revision, config);
  const base = select(snapshot);
  const roots = base.program.getRootFileNames();
  const ordinaryRoots = roots.filter((n) => !isMacroSource(requireSourceFile(base.program, n)));
  function originalConfig(): Record<string, unknown> {
    const cfg = base.program.getConfigSourceFile(config);
    if (!cfg) {
      throw new Error(`No native config source: ${config}`);
    }
    const decoded = api.parseConfigFileTextToJson(config, cfg.text);
    if (decoded.error) {
      reportDiagnostics([decoded.error], api);
    }
    if (!decoded.config || typeof decoded.config !== "object") {
      throw new Error(`TypeScript did not return a config object: ${config}`);
    }
    return decoded.config as Record<string, unknown>;
  }
  let applicationConfig: string | undefined;
  function open(
    overlays: readonly (readonly [string, string])[],
    view: "authoring" | "application" = "authoring",
    maps: boolean | "host" = false,
  ) {
    const rows: [string, string][] = [];
    for (const [file, text] of overlays) {
      const sf = base.program.getSourceFile(file);
      if (
        !sf ||
        !sameFile(sf.fileName, file) ||
        sf.canonicalSourceFileName ||
        base.program.getSourceFileMetadata(file)?.isDefaultLibrary
      ) {
        throw new Error(
          `${file}: a configured overlay requires an original project source, not a redirected file, library or mapper supplement.`,
        );
      }
      rows.push([sf.fileName, text]);
    }
    const cut = view === "application" && ordinaryRoots.length !== roots.length;
    if (maps) {
      // Private native ownership witnesses only. Reset inherited map routes
      // so both declaration and build-helper proofs locate authored files.
      const parsed = originalConfig();
      const own = parsed.compilerOptions;
      rows.push([
        config,
        JSON.stringify({
          ...parsed,
          ...(cut ? { files: ordinaryRoots, include: [] } : {}),
          compilerOptions: {
            ...(own && typeof own === "object" ? own : {}),
            ...(maps === "host"
              ? { sourceMap: true, inlineSourceMap: false, inlineSources: false }
              : {
                  declaration: true,
                  declarationMap: true,
                  // Native declaration-map coordinates exclude the encoding BOM.
                  // The public emit keeps the user's setting.
                  emitBOM: false,
                }),
            sourceRoot: null,
            mapRoot: null,
          },
        }),
      ]);
    } else if (cut) {
      if (!applicationConfig) {
        applicationConfig = JSON.stringify({
          ...originalConfig(),
          files: ordinaryRoots,
          include: [],
        });
      }
      rows.push([config, applicationConfig]);
    }
    return snapshot.update({ ensurePrograms: true, fileSystem: createFileSystemLayer(rows) });
  }
  const owned = lifetime.move();
  const verifyImportProfile = nativeConditionOwners(base, (customConditions) => {
    const parsed = originalConfig();
    const compilerOptions = parsed.compilerOptions;
    const text = JSON.stringify({
      ...parsed,
      compilerOptions: {
        ...(compilerOptions && typeof compilerOptions === "object" ? compilerOptions : {}),
        customConditions,
      },
    });
    const revision = owned.use(
      snapshot.update({
        ensurePrograms: true,
        fileSystem: createFileSystemLayer([[config, text]]),
      }),
    );
    const profile = select(revision);
    reportDiagnostics(profile.parsedCommandLine.errors, profile.program);
    return profile;
  });
  return {
    api,
    config,
    base,
    ordinaryRoots,
    withAuthorPeer: authorPeers(base, key, (file, text) => open([[file, text]]), select),
    verifyImportProfile,
    open,
    select,
    [Symbol.dispose]: () => owned.dispose(),
  };
}
export type ConfiguredSession = ReturnType<typeof openConfiguredProject>;
