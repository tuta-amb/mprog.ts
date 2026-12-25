/** A declaration consumer is a separate native, nonexecuting program, not the
 * mapped authoring project. Check the actual prospective published bytes. */
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import * as ts from "typescript/ast";
import { createFileSystemLayer } from "typescript/fs";
import { toRootedFilePath } from "typescript/path";
import {
  API,
  type EmitOutput,
  formatDiagnostics,
  type Program,
  type Project,
  type RawCompilerOptions,
  sortAndDeduplicateDiagnostics,
} from "typescript/sync";
import { loadMetaDeclarations, META_SPECIFIER } from "./ambient.ts";
import { unsuppressedText } from "./compiler-proof.ts";
import { verifyPublicOwners } from "./configured-public-owners.ts";
import { projectInputMask } from "./project-input-mask.ts";

function declarationName(name: string) {
  return [".d.ts", ".d.mts", ".d.cts"].some((extension) => name.endsWith(extension));
}

function mapperName(name: string) {
  // Physical macro extension, not a package name such as "tmacro" or an
  // ordinary declaration named "tool.tmacro.d.ts". Supplemental identity is
  // established through native source metadata and the author graph below.
  return name.toLowerCase().endsWith(".tmacro");
}

function mapperSource(sf: ts.SourceFile) {
  return !!sf.contentMapper || !!sf.canonicalSourceFileName || mapperName(sf.fileName);
}

/** An authored/native-emitted resolution-mode is explicit even if the implied
 * package mode changes. The compiler still determines its actual mode. */
function explicitModuleMode(specifier: ts.Node) {
  let usage = specifier.parent;
  if (ts.isLiteralTypeNode(usage) && ts.isImportTypeNode(usage.parent)) {
    usage = usage.parent;
  }
  return (
    ts.isExternalModuleReference(usage) ||
    ((ts.isImportDeclaration(usage) ||
      ts.isExportDeclaration(usage) ||
      ts.isImportTypeNode(usage)) &&
      !!usage.attributes?.attributes.some((a) => a.name.text === "resolution-mode"))
  );
}

function consumerOptions(application: Project): RawCompilerOptions {
  const o = application.program.getCompilerOptions();
  return {
    target: o.target,
    module: o.module,
    moduleResolution: o.moduleResolution,
    moduleSuffixes: o.moduleSuffixes,
    moduleDetection: o.moduleDetection,
    customConditions: o.customConditions,
    resolvePackageJsonExports: o.resolvePackageJsonExports,
    resolvePackageJsonImports: o.resolvePackageJsonImports,
    preserveSymlinks: o.preserveSymlinks,
    jsx: o.jsx,
    jsxImportSource: o.jsxImportSource,
    jsxFactory: o.jsxFactory,
    jsxFragmentFactory: o.jsxFragmentFactory,
    lib: o.lib,
    libReplacement: o.libReplacement,
    noLib: o.noLib,
    types: o.types,
    resolveJsonModule: o.resolveJsonModule,
    allowImportingTsExtensions: o.allowImportingTsExtensions,
    // No paths, rootDirs, custom typeRoots, mapper or original config. These
    // authoring conveniences must not lend an unshipped source to a consumer.
    // These settings can change native types even when all owners match.
    strict: o.strict,
    noImplicitAny: o.noImplicitAny,
    noImplicitThis: o.noImplicitThis,
    strictBindCallApply: o.strictBindCallApply,
    strictBuiltinIteratorReturn: o.strictBuiltinIteratorReturn,
    strictFunctionTypes: o.strictFunctionTypes,
    strictNullChecks: o.strictNullChecks,
    strictPropertyInitialization: o.strictPropertyInitialization,
    useUnknownInCatchVariables: o.useUnknownInCatchVariables,
    exactOptionalPropertyTypes: o.exactOptionalPropertyTypes,
    noUncheckedIndexedAccess: o.noUncheckedIndexedAccess,
    noPropertyAccessFromIndexSignature: o.noPropertyAccessFromIndexSignature,
    noEmit: true,
    noCheck: false,
    skipLibCheck: false,
    skipDefaultLibCheck: false,
    noUncheckedSideEffectImports: true,
  };
}

function nativeKey(program: Program, name: string): string {
  return program.getCanonicalFileName(isAbsolute(name) ? toRootedFilePath(name, undefined) : name);
}

function physicalKey(program: Program, name: string) {
  if (!isAbsolute(name)) {
    return nativeKey(program, name);
  }
  try {
    return nativeKey(program, realpathSync.native(name));
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      return nativeKey(program, name);
    }
    throw error;
  }
}

/** Check prospective declarations before publishing a configured macro build. */
export function verifyStandaloneDeclarations(
  application: Project,
  emit: EmitOutput,
  removedPaths: readonly string[],
  at: string,
): void {
  function refuse(reason: string): never {
    throw new Error(`${at}: standalone declaration proof: ${reason}`);
  }
  const author = application.program;
  const options = author.getCompilerOptions();
  const entries = new Map([...emit.outputFiles].map(([name, file]) => [name, file.text]));
  const roots: string[] = [];
  const outputOwners = new Map<string, ts.SourceFile>();
  for (const [name, file] of emit.outputFiles) {
    const owner = file.sourceFileName && author.getSourceFile(file.sourceFileName);
    if (mapperName(name) || (owner && mapperSource(owner))) {
      refuse(`native output ${name} belongs to a compiler-owned macro source`);
    }
    if (owner) {
      outputOwners.set(nativeKey(author, name), owner);
    }
    if (declarationName(name)) {
      if (!owner || owner.isDeclarationFile) {
        refuse(`native declaration ${name} has no ordinary emitting source`);
      }
      roots.push(name);
    }
  }
  if (!roots.length) {
    const expected =
      !options.noEmit &&
      (options.declaration || options.emitDeclarationOnly) &&
      author.getRootFileNames().some((name) => {
        const sf = author.getSourceFile(name);
        return (
          sf && !sf.isDeclarationFile && !mapperSource(sf) && sf.scriptKind !== ts.ScriptKind.JSON
        );
      });
    if (expected) {
      refuse("native emission did not supply the expected application declarations");
    }
    return;
  }
  if (emit.emitSkipped || emit.diagnostics.length) {
    refuse("native declaration emission was not a complete checked result");
  }

  const emitted = new Set([...entries.keys()].map((name) => nativeKey(author, name)));
  const originalRoots = new Set(author.getRootFileNames().map((name) => nativeKey(author, name)));
  const authorSources = new Set<string>();
  const authorFiles = new Map<string, ts.SourceFile>();
  const mappedModules = new Set<string>();
  const mappedTypeReferences = new Set<string>();
  function mapped(target: { resolvedFileName: string } | undefined) {
    const file = target && author.getSourceFile(target.resolvedFileName);
    return !!file && mapperSource(file);
  }
  for (const name of author.getSourceFileNames()) {
    const sf = author.getSourceFile(name);
    const metadata = author.getSourceFileMetadata(name);
    if (!sf || metadata?.isDefaultLibrary) {
      continue;
    }
    const physical = physicalKey(author, sf.fileName);
    authorFiles.set(physical, sf);
    if (
      originalRoots.has(nativeKey(author, name)) ||
      !metadata?.isFromExternalLibrary ||
      mapperSource(sf)
    ) {
      authorSources.add(physical);
    }
    for (const spec of sf.imports) {
      if (
        (ts.isStringLiteral(spec) || ts.isNoSubstitutionTemplateLiteral(spec)) &&
        mapped(author.getResolvedModuleFromModuleSpecifier(spec))
      ) {
        mappedModules.add(spec.text);
      }
    }
    for (const ref of sf.typeReferenceDirectives) {
      if (
        mapped(author.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective(ref, sf.fileName))
      ) {
        mappedTypeReferences.add(ref.fileName);
      }
    }
  }
  const meta = loadMetaDeclarations();
  const mask = projectInputMask(removedPaths);
  const retired = mask.forRoots(roots).filter((name) => !emitted.has(nativeKey(author, name)));
  using api = new API({ cwd: application.currentDirectory, runExternalCode: false, fs: mask.fs });
  const compilerOptions = consumerOptions(application);
  function open(rootFiles: string[], overlays: ReadonlyMap<string, string> = new Map()) {
    const files = new Map<string, string>(entries);
    for (const [name, text] of overlays) {
      files.set(name, text);
    }
    return api.createSnapshot({
      createPrograms: [{ rootFiles, compilerOptions }],
      fileSystem: createFileSystemLayer([...files], { removedPaths: retired }),
    });
  }
  function declaration(program: Program, name: string) {
    const sf = program.getSourceFile(name);
    if (!sf?.isDeclarationFile || nativeKey(program, sf.fileName) !== nativeKey(program, name)) {
      refuse(`the emitted declaration ${name} was not loaded at its native output path`);
    }
    return sf;
  }
  function entryGroups() {
    if (roots.length === 1) {
      return [roots];
    }
    // Only classify here. Sibling roots can silently supply globals that a
    // real import of a single emitted module would never load.
    using classification = open(roots);
    const program = classification.operation.createdPrograms[0];
    const groups: string[][] = [];
    const scripts: string[] = [];
    for (const name of roots) {
      if (ts.isExternalModule(declaration(program, name))) {
        groups.push([name]);
      } else {
        scripts.push(name);
      }
    }
    if (scripts.length) {
      groups.push(scripts);
    }
    return groups;
  }
  function inspect(snapshot: ReturnType<typeof open>, rootFiles: string[]) {
    const program = snapshot.operation.createdPrograms[0];
    const unsuppressed = new Map<string, string>();
    const producers = new Map<string, ts.SourceFile>();
    const loaded: string[] = [];
    for (const name of rootFiles) {
      declaration(program, name);
    }
    for (const name of program.getSourceFileNames()) {
      const metadata = program.getSourceFileMetadata(name);
      if (metadata?.isDefaultLibrary) {
        continue;
      }
      const sf = program.getSourceFile(name);
      if (!sf) {
        refuse(`native consumer did not load ${name}`);
      }
      if (mapperSource(sf) || sf.originalText === meta) {
        refuse(`the public declaration graph depends on compiler-owned ${sf.fileName}`);
      }
      if (emitted.has(nativeKey(author, sf.fileName))) {
        if (sf.isDeclarationFile) {
          loaded.push(sf.fileName);
        } else if (sf.scriptKind !== ts.ScriptKind.JSON) {
          refuse(`the public declaration graph substitutes non-declaration output ${sf.fileName}`);
        }
      } else if (
        !metadata?.isFromExternalLibrary ||
        authorSources.has(physicalKey(author, sf.fileName))
      ) {
        refuse(`the public declaration graph borrows unshipped application source ${sf.fileName}`);
      }
      // A successful independent typecheck is not enough if the author saw a
      // mapped declaration while the downstream checker silently fell back to
      // an ordinary sibling (.d.ts, @types, another conditional branch). For
      // each exposed spelling that was mapped anywhere in the author graph,
      // require the native emitting/physical owner's actual ordinary edge to
      // resolve to the very same consumer declaration. An emitted import which
      // the native emitter synthesized but whose provenance is not provable
      // must not certify a different ABI. Related package *subpaths* are not
      // equivalent spellings and do not enter this narrow check. A retained
      // ordinary edge must also keep its native physical owner (or the native
      // producer of its prospective emitted file): an author's path alias or
      // even a package ID is not evidence that two files declare the same API.
      const owner =
        outputOwners.get(nativeKey(author, sf.fileName)) ??
        authorFiles.get(physicalKey(author, sf.fileName));
      if (owner) {
        producers.set(sf.fileName, owner);
      }
      const sourceName = sf.fileName;
      type Resolution = { resolvedFileName: string };
      const modeChanged =
        owner &&
        author.getSourceFileMetadata(owner.fileName)?.impliedNodeFormat !==
          metadata?.impliedNodeFormat;
      function originalResolution(
        specifier: string,
        sameMode: Resolution | undefined,
        explicitMode: boolean,
        authored: () => readonly (Resolution | undefined)[],
      ) {
        if (sameMode && (!modeChanged || explicitMode)) {
          return sameMode;
        }
        // Moving a declaration into a different package scope can change its
        // implicit native import/require mode. A cache lookup under that new
        // mode is not evidence that the author never had this edge. Consult
        // the original native imports, not a reconstructed resolution rule.
        // If the original owner selected several distinct targets, we cannot
        // certify ambiguous provenance after such a move.
        let result = sameMode;
        for (const edge of authored()) {
          if (!edge) {
            continue;
          }
          if (
            result &&
            physicalKey(author, result.resolvedFileName) !==
              physicalKey(author, edge.resolvedFileName)
          ) {
            refuse(
              `${sourceName}: the public declaration edge ${specifier} has ambiguous original native declaration identity after a package mode change`,
            );
          }
          result ??= edge;
        }
        return result;
      }
      function verifyEdge(
        specifier: string,
        original: Resolution | undefined,
        resolved: Resolution | undefined,
        mappedSpelling: boolean,
      ) {
        const before = original && author.getSourceFile(original.resolvedFileName);
        const fromMapped = !!before && mapperSource(before);
        if (!mappedSpelling && !original) {
          return;
        }
        const after = resolved && program.getSourceFile(resolved.resolvedFileName);
        const afterOwner = after && (outputOwners.get(nativeKey(author, after.fileName)) ?? after);
        const resolvedOwner =
          resolved &&
          (outputOwners.get(nativeKey(author, resolved.resolvedFileName))?.fileName ??
            resolved.resolvedFileName);
        if (
          !original ||
          !before ||
          fromMapped ||
          !afterOwner ||
          !resolvedOwner ||
          physicalKey(author, original.resolvedFileName) !== physicalKey(author, resolvedOwner) ||
          physicalKey(author, before.fileName) !== physicalKey(author, afterOwner.fileName)
        ) {
          refuse(
            `${sourceName}: the public declaration edge ${specifier} has no preserved ordinary native declaration identity${fromMapped || mappedSpelling ? "; a mapped signature cannot be replaced by a fallback" : "; the physical declaration owner changed"}`,
          );
        }
      }
      for (const spec of sf.imports) {
        if (!ts.isStringLiteral(spec) && !ts.isNoSubstitutionTemplateLiteral(spec)) {
          continue;
        }
        const resolved = program.getResolvedModuleFromModuleSpecifier(spec);
        verifyEdge(
          spec.text,
          owner &&
            originalResolution(
              spec.text,
              author.getResolvedModule(
                owner.fileName,
                spec.text,
                program.getModeForUsageLocation(sf.fileName, spec),
              ),
              explicitModuleMode(spec),
              () =>
                owner.imports.flatMap((edge) =>
                  (ts.isStringLiteral(edge) || ts.isNoSubstitutionTemplateLiteral(edge)) &&
                  edge.text === spec.text
                    ? [author.getResolvedModuleFromModuleSpecifier(edge)]
                    : [],
                ),
            ),
          resolved,
          mappedModules.has(spec.text),
        );
        if (
          mapperName(spec.text) ||
          (resolved?.packageId?.name === "mprog.ts" &&
            (spec.text === META_SPECIFIER ||
              resolved.packageId.subModuleName === "types/meta.d.ts"))
        ) {
          refuse(
            `${sf.fileName}: the public declaration graph references compile-only ${spec.text}`,
          );
        }
      }
      for (const ref of sf.referencedFiles) {
        if (mapperName(ref.fileName)) {
          refuse(
            `${sf.fileName}: the public declaration graph references compile-only ${ref.fileName}`,
          );
        }
      }
      for (const ref of sf.typeReferenceDirectives) {
        const resolved = program.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective(
          ref,
          sf.fileName,
        );
        verifyEdge(
          ref.fileName,
          owner &&
            originalResolution(
              ref.fileName,
              author.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective(
                ref,
                owner.fileName,
              ),
              ref.resolutionMode !== undefined,
              () =>
                owner.typeReferenceDirectives
                  .filter((edge) => edge.fileName === ref.fileName)
                  .map((edge) =>
                    author.getResolvedTypeReferenceDirectiveFromTypeReferenceDirective(
                      edge,
                      owner.fileName,
                    ),
                  ),
            ),
          resolved,
          mappedTypeReferences.has(ref.fileName),
        );
        if (
          resolved?.packageId?.name === "mprog.ts" &&
          (ref.fileName === META_SPECIFIER ||
            resolved.packageId.subModuleName === "types/meta.d.ts")
        ) {
          refuse(
            `${sf.fileName}: the public declaration graph references compile-only ${ref.fileName}`,
          );
        }
      }
      const checked = unsuppressedText(sf);
      if (checked !== undefined) {
        unsuppressed.set(sf.fileName, checked);
      }
    }
    const diagnostics = [
      ...program.getConfigFileParsingDiagnostics(),
      ...program.getProgramDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(),
      ...program.getSemanticDiagnostics(),
    ];
    if (diagnostics.length) {
      refuse(formatDiagnostics(sortAndDeduplicateDiagnostics(diagnostics), program).trim());
    }
    const consumer = snapshot.getProject(program.id);
    if (!consumer) {
      refuse("missing native declaration consumer");
    }
    // Producer-backed declarations are visited directly by the owner proof.
    // Include every one in this native closure, even behind a re-export.
    verifyPublicOwners(application, consumer, loaded, producers, refuse);
    return unsuppressed;
  }
  for (const rootFiles of entryGroups()) {
    using initial = open(rootFiles);
    const directives = inspect(initial, rootFiles);
    if (directives.size) {
      // Neutralize directives throughout this closure in the proof view only.
      using proof = open(rootFiles, directives);
      inspect(proof, rootFiles);
    }
  }
}
