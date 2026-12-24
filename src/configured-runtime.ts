/** Private, checked transport of a named ESM value into a configured application.
 * The TypeScript program proves declaration identity. Node resolves executable
 * edges; native emit supplies ownership and the actual publication filenames. */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { type API, type EmitOutput, ModuleKind, type Project, SymbolFlags } from "typescript/sync";
import {
  observeImportConditions,
  verifyConditionalResolution,
  verifyImportConditions,
} from "./configured-conditions.ts";
import { type ConfiguredSession, isMacroSource, sameFile } from "./configured-native.ts";
import { guardHostedMapRoute } from "./source-map-address.ts";

export interface RuntimeReference {
  readonly at: string;
  readonly origin: string;
  readonly specifier: string;
  readonly exportName: string;
  readonly target: string;
  readonly declarations: readonly string[];
  readonly local: boolean;
  /** An ordinary authored named import, typed by an external mapped package condition. */
  readonly conditional?: true;
}
export interface RuntimeEdge {
  readonly ref: RuntimeReference;
  readonly caller: string;
  readonly alias: string;
}
interface Observation {
  readonly path: string;
  readonly revision: string | null;
}
export interface RuntimeProof {
  readonly at: string;
  readonly exportName: string;
  readonly importer: string;
  readonly origin: string;
  readonly originalSpecifier: string;
  readonly specifier: string;
  readonly url: string;
  readonly local: boolean;
  readonly observations: readonly Observation[];
  /** Recheck the original and emitted package conditions in each fresh planner. */
  readonly conditional?: { readonly declaration?: string; readonly conditions: readonly string[] };
}
function fail(at: string, reason: string): never {
  throw new Error(`${at}: runtime transport: ${reason}`);
}
function relativeSpecifier(text: string) {
  return text.startsWith("./") || text.startsWith("../");
}
function moduleSpecifier(item: ts.ImportSpecifier) {
  const stmt = item.parent.parent.parent;
  return ts.isImportDeclaration(stmt) ? stmt : undefined;
}
function checkedBinding(p: Project, item: ts.ImportSpecifier, at: string, conditional = false) {
  const stmt = moduleSpecifier(item);
  if (
    !stmt ||
    !ts.isStringLiteral(stmt.moduleSpecifier) ||
    stmt.attributes ||
    item.isTypeOnly ||
    stmt.importClause?.phaseModifier
  ) {
    return fail(at, "expected a named ESM value import without attributes");
  }
  const spec = stmt.moduleSpecifier;
  const mode = p.program.getModeForUsageLocation(spec.getSourceFile().fileName, spec);
  if (mode === ModuleKind.CommonJS) {
    return fail(at, "CommonJS resolution is not an ESM executable identity");
  }
  const resolution = p.program.getResolvedModuleFromModuleSpecifier(spec);
  const target = resolution && p.program.getSourceFile(resolution.resolvedFileName);
  const symbol = p.checker.getSymbolAtLocation(item.name);
  const exported = symbol && symbol.flags & SymbolFlags.Alias && p.checker.getAliasedSymbol(symbol);
  if (
    !target ||
    !resolution ||
    !sameFile(resolution.resolvedFileName, target.fileName) ||
    target.canonicalSourceFileName ||
    (!conditional && target.contentMapper) ||
    !exported ||
    !(exported.flags & SymbolFlags.Value) ||
    !exported.declarations.length
  ) {
    return fail(at, "no unique physical native value binding for the runtime import");
  }
  if (conditional) {
    if (
      !isMacroSource(target) ||
      !p.program.getSourceFileMetadata(target.fileName)?.isFromExternalLibrary ||
      !resolution.isExternalLibraryImport ||
      relativeSpecifier(spec.text) ||
      spec.text.startsWith("/") ||
      /[\\:%?#]/u.test(spec.text) ||
      exported.declarations.some(
        (d) => !sameFile(d.resolve()?.getSourceFile().fileName ?? "", target.fileName),
      )
    ) {
      return fail(
        at,
        "the mapped type owner is not the bound declaration of an ordinary external package import",
      );
    }
  }
  return {
    specifier: spec.text,
    exportName: (item.propertyName ?? item.name).text,
    target: target.fileName,
    declarations: exported.declarations
      .map((d) => {
        const node = d.resolve();
        if (!node) {
          return fail(at, "runtime export declaration is unavailable");
        }
        return JSON.stringify([node.getSourceFile().fileName, node.getText()]);
      })
      .sort(),
    local:
      !target.isDeclarationFile &&
      !p.program.getSourceFileMetadata(target.fileName)?.isFromExternalLibrary,
  };
}
/** This receives the actual native import declaration, never a guessed file or
 * a spelling supplied by macro code. Its result is private compiler evidence. */
export function runtimeReference(
  p: Project,
  item: ts.ImportSpecifier,
  at: string,
  profile: "quote" | "conditional" = "quote",
): RuntimeReference {
  const conditional = profile === "conditional";
  const binding = checkedBinding(p, item, at, conditional);
  const source = item.getSourceFile();
  if (
    binding.local !== relativeSpecifier(binding.specifier) ||
    /[\\:%?#]/u.test(binding.specifier) ||
    binding.specifier.startsWith("/")
  ) {
    return fail(
      at,
      "only native local relative imports and bare package exports have an executable transport profile",
    );
  }
  return {
    at,
    origin: source.canonicalSourceFileName ?? source.fileName,
    ...binding,
    ...(conditional && { conditional: true as const }),
  };
}

function jsProduct(emit: EmitOutput, source: string, at: string) {
  const outputs = [...emit.outputFiles].filter(
    ([name, file]) =>
      /\.m?js$/u.test(name) && file.sourceFileName && sameFile(file.sourceFileName, source),
  );
  if (emit.emitSkipped || emit.diagnostics.length || outputs.length !== 1) {
    return fail(at, `expected one retained native JS product for ${source}`);
  }
  return outputs[0];
}
function portablePath(from: string, to: string, at: string) {
  const path = relative(dirname(from), to);
  if (isAbsolute(path) || !path || /[%?#]/u.test(path)) {
    return fail(at, "native output paths cannot form a portable relative ESM link");
  }
  const text = path.split(sep).join("/");
  return text.startsWith("../") ? text : `./${text}`;
}
/** A prospective JS emit is a naming query, not an application artifact. The
 * final whole-project emit must independently establish both owners again. */
export function runtimeImport(p: Project, ref: RuntimeReference, caller: string): string {
  if (!ref.local) {
    return ref.specifier;
  }
  guardHostedMapRoute(p, [caller, ref.target]);
  const emit = p.program.getJavaScriptEmit([caller, ref.target]);
  return portablePath(
    jsProduct(emit, caller, ref.at)[0],
    jsProduct(emit, ref.target, ref.at)[0],
    ref.at,
  );
}

function revision(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  if (!stat.isFile()) {
    throw new Error(`Runtime proof requires a regular file: ${path}`);
  }
  return JSON.stringify([
    realpathSync(path),
    createHash("sha256").update(readFileSync(path)).digest("hex"),
  ]);
}
function resolveESM(specifier: string, importer: string, at: string) {
  const parent = pathToFileURL(importer);
  // Node ignores the optional parent unless explicitly enabled. Never accept
  // the compiler module's unrelated URL as the imported module's context.
  const probe = "./mprog-resolution-parent-probe.mjs";
  if (import.meta.resolve(probe, parent) !== new URL(probe, parent).href) {
    return fail(
      at,
      "Node's --experimental-import-meta-resolve is required in the fresh build worker",
    );
  }
  try {
    const result = import.meta.resolve(specifier, parent);
    if (!result.startsWith("file:") || new URL(result).search || new URL(result).hash) {
      return fail(at, "unsupported executable URL");
    }
    return result;
  } catch (error) {
    return fail(
      at,
      `Node cannot resolve ${JSON.stringify(specifier)} from ${importer}: ${String(error)}`,
    );
  }
}
function manifest(path: string): boolean {
  return basename(path).toLowerCase() === "package.json";
}
/** A recovered TS AST can still contain an export declaration that Node
 * cannot parse (including duplicate exports or TS-only syntax in a .js).
 * Check exactly the planned/surviving text without loading its dependencies
 * or executing even the module initializer. */
function moduleSyntax(path: string, text: string, at: string) {
  const checked = spawnSync(process.execPath, ["--check", "--input-type=module"], {
    input: text,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 65_536,
    windowsHide: true,
    // NODE_OPTIONS can preload code even for --check. Remove all case
    // spellings, including on Windows where environment keys ignore case.
    env: Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "NODE_OPTIONS"),
    ),
  });
  if (checked.error || checked.status !== 0) {
    const detail =
      checked.error?.message ??
      checked.stderr?.match(/^SyntaxError:.*$/mu)?.[0] ??
      `Node exited with ${checked.status ?? checked.signal}`;
    fail(at, `cannot verify Node ESM syntax for ${path}: ${detail}`);
  }
}
function importsName(stmt: ts.Statement, local: string): boolean {
  if (!ts.isImportDeclaration(stmt)) {
    return false;
  }
  const clause = stmt.importClause;
  const bindings = clause?.namedBindings;
  return (
    clause?.name?.text === local ||
    (!!bindings &&
      (ts.isNamespaceImport(bindings)
        ? bindings.name.text === local
        : bindings.elements.some((item) => item.name.text === local)))
  );
}
function directExport(api: API, path: string, text: string, name: string, at: string) {
  using parsed = api.createSourceFile(path, text);
  const statements = parsed.sourceFile.statements;
  const exported = statements.some((stmt) => {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      // Node's syntax check already rejected missing local bindings and duplicate
      // exports. An imported binding is the one remaining case that needs another
      // module's link record; do not certify it from this module's text.
      const item = stmt.exportClause.elements.find((item) => item.name.text === name);
      return (
        !!item && !statements.some((s) => importsName(s, (item.propertyName ?? item.name).text))
      );
    }
    const modifiers = stmt.getModifiers() ?? [];
    if (
      !modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
      modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    ) {
      return false;
    }
    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
      return stmt.name?.text === name;
    }
    return (
      ts.isVariableStatement(stmt) &&
      stmt.declarationList.declarations.some(
        (decl) => ts.isIdentifier(decl.name) && decl.name.text === name,
      )
    );
  });
  if (!exported) {
    fail(
      at,
      `executable target has no locally verified named ESM export ${JSON.stringify(name)}; indirect re-exports are not supported`,
    );
  }
}

/** A mapped declaration is only a type witness for an ordinary package. Reject
 * a missing/incompatible actual executable before unrelated builders can run.
 * The final emitted importer and its post-publication scope are proved again.
 * Never initialize the package in either check. */
export function admitConditionalImports(
  session: ConfiguredSession,
  edges: readonly RuntimeEdge[],
): void {
  const { api, base: p } = session;
  const checked = new Map<string, string>();
  for (const { ref } of edges) {
    const url = resolveESM(ref.specifier, ref.origin, ref.at);
    verifyConditionalResolution(
      ref.specifier,
      ref.origin,
      url,
      ref.target,
      p.parsedCommandLine.options.customConditions ?? [],
      ref.at,
      (actual) =>
        session.verifyImportProfile(ref.specifier, ref.origin, actual, ref.at, true, [
          ref.exportName,
        ]),
    );
    const path = fileURLToPath(url);
    let text = checked.get(path);
    if (text === undefined) {
      text = readFileSync(path, "utf8");
      moduleSyntax(path, text, ref.at);
      checked.set(path, text);
    }
    directExport(api, path, text, ref.exportName, ref.at);
  }
}

/** Every transported bare package uses the configured Node condition profile,
 * not just packages with mapped type signatures. Ordinary @types packages
 * need not share a physical directory with the executable they describe. */
function packageProfile(
  session: ConfiguredSession,
  typedOrigin: string,
  exportName: string,
  specifier: string,
  importer: string,
  url: string,
  conditions: readonly string[],
  at: string,
  declaration?: string,
) {
  const verify = (actual: readonly string[]) =>
    session.verifyImportProfile(specifier, typedOrigin, actual, at, true, [exportName]);
  if (declaration !== undefined) {
    return verifyConditionalResolution(
      specifier,
      importer,
      url,
      declaration,
      conditions,
      at,
      verify,
    );
  }
  verifyImportConditions(specifier, importer, url, conditions, at, verify);
  return findPackageJSON(specifier, pathToFileURL(importer));
}

/** A relative URL proves where to find a local product, not what its selected
 * export means under Node's conditions. Compare the physical producer's
 * native declaration family; an unrelated package edge imposes no condition. */
function verifyLocalProfile(
  session: ConfiguredSession,
  proof: Omit<RuntimeProof, "observations" | "conditional" | "local">,
) {
  const actual = observeImportConditions(proof.specifier, proof.importer, proof.url, proof.at);
  session.verifyImportProfile(
    proof.originalSpecifier,
    proof.origin,
    actual.conditions,
    proof.at,
    true,
    [proof.exportName],
  );
}

export function verifyRuntimeImports(
  session: ConfiguredSession,
  p: Project,
  emit: EmitOutput,
  edges: readonly RuntimeEdge[],
  removedPaths: readonly string[],
): RuntimeProof[] {
  const api = session.api;
  const outputs = new Map([...emit.outputFiles].map(([name, file]) => [resolve(name), file.text]));
  const removed = new Set(removedPaths.map((name) => resolve(name)));
  const checkedSyntax = new Map<string, string>();
  return edges.map(({ ref, caller, alias }) => {
    const observed = new Map<string, string | null>();
    function observe(path: string) {
      const rev = revision(path);
      observed.set(path, rev);
      return rev;
    }
    function postText(name: string) {
      const path = resolve(name);
      const planned = outputs.get(path);
      if (planned !== undefined) {
        return planned;
      }
      if (removed.has(path)) {
        return undefined;
      }
      return observe(path) === null ? undefined : readFileSync(path, "utf8");
    }
    // This is a format witness, not package resolution. Support explicit
    // module scope (or .mjs), without guessing Node's syntax detection.
    function esm(path: string) {
      if (path.endsWith(".mjs")) {
        return;
      }
      if (path.endsWith(".js")) {
        for (let dir = dirname(path); ; dir = dirname(dir)) {
          if (basename(dir) === "node_modules") {
            break;
          }
          const file = resolve(dir, "package.json");
          const text = postText(file);
          if (text !== undefined) {
            if ((JSON.parse(text) as { type?: unknown }).type === "module") {
              return;
            }
            break;
          }
          if (dirname(dir) === dir) {
            break;
          }
        }
      }
      fail(ref.at, `no explicit post-publication ESM format for ${path}`);
    }
    const sf = p.program.getSourceFile(caller);
    if (!sf || !sameFile(sf.fileName, caller)) {
      return fail(ref.at, "generated importer is not an owned native source");
    }
    const items = sf.statements.filter(ts.isImportDeclaration).flatMap((stmt) => {
      const names = stmt.importClause?.namedBindings;
      return names && ts.isNamedImports(names)
        ? names.elements.filter((item) => item.name.text === alias)
        : [];
    });
    if (items.length !== 1) {
      return fail(ref.at, "generated runtime alias has no unique checked import");
    }
    const rebound = checkedBinding(p, items[0], ref.at, ref.conditional);
    if (
      JSON.stringify(rebound.declarations) !== JSON.stringify(ref.declarations) ||
      rebound.exportName !== ref.exportName ||
      !sameFile(rebound.target, ref.target) ||
      rebound.local !== ref.local
    ) {
      return fail(ref.at, "the generated runtime export changed native declaration identity");
    }
    const [importer, js] = jsProduct(emit, caller, ref.at);
    const target = ref.local ? jsProduct(emit, ref.target, ref.at)[0] : undefined;
    const specifier = target ? portablePath(importer, target, ref.at) : ref.specifier;
    if (rebound.specifier !== specifier) {
      return fail(ref.at, "generated specifier changed executable subpath");
    }
    // Ensure native emit preserved the exact static edge (never certify an
    // erased import or a transformation to another loader kind).
    using parsed = api.createSourceFile(importer, js.text);
    const retained = parsed.sourceFile.statements.filter(ts.isImportDeclaration).some((stmt) => {
      const names = stmt.importClause?.namedBindings;
      return (
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.moduleSpecifier.text === specifier &&
        !stmt.attributes &&
        names &&
        ts.isNamedImports(names) &&
        names.elements.some(
          (item) =>
            item.name.text === alias && (item.propertyName ?? item.name).text === ref.exportName,
        )
      );
    });
    if (!retained) {
      return fail(ref.at, "native JS did not retain the generated named ESM import");
    }
    esm(importer);
    if (!target) {
      // A changed package manifest can change bare/self-export resolution.
      // Node resolves today's filesystem; do not invent a resolver overlay.
      for (const file of new Set([...outputs.keys(), ...removed])) {
        if (manifest(file)) {
          const current = observe(file);
          const planned = outputs.get(file);
          if (
            (planned === undefined && current !== null) ||
            (planned !== undefined && (current === null || readFileSync(file, "utf8") !== planned))
          ) {
            return fail(
              ref.at,
              "bare package resolution with changed publication manifests is not supported",
            );
          }
        }
      }
    }
    const url = resolveESM(specifier, importer, ref.at);
    const identity = {
      at: ref.at,
      exportName: ref.exportName,
      importer,
      origin: ref.origin,
      originalSpecifier: ref.specifier,
      specifier,
      url,
    };
    if (target) {
      if (url !== pathToFileURL(target).href) {
        return fail(ref.at, "Node selected a different native output target");
      }
      verifyLocalProfile(session, identity);
    } else {
      if (resolveESM(ref.specifier, ref.origin, ref.at) !== url) {
        return fail(
          ref.at,
          "Node selected a different physical package executable from the emitted importer",
        );
      }
      for (const parent of [importer, ref.origin]) {
        const metadata = packageProfile(
          session,
          ref.origin,
          ref.exportName,
          specifier,
          parent,
          url,
          p.parsedCommandLine.options.customConditions ?? [],
          ref.at,
          ref.conditional ? ref.target : undefined,
        );
        if (metadata) {
          observe(metadata);
        }
      }
    }
    const executable = fileURLToPath(url);
    const bytes = postText(executable);
    if (bytes === undefined) {
      return fail(ref.at, "executable target is missing or retired from the native product plan");
    }
    esm(executable);
    // Many generated edges can refer to the same executable. Reuse a syntax
    // result only for this ESM proof batch, for the exact path and text.
    if (checkedSyntax.get(executable) !== bytes) {
      moduleSyntax(executable, bytes, ref.at);
      checkedSyntax.set(executable, bytes);
    }
    directExport(api, executable, bytes, ref.exportName, ref.at);
    return {
      ...identity,
      local: ref.local,
      ...(!ref.local && {
        conditional: {
          ...(ref.conditional && { declaration: ref.target }),
          conditions: [...new Set(p.parsedCommandLine.options.customConditions ?? [])],
        },
      }),
      observations: [...observed].map(([path, revision]) => ({ path, revision })),
    };
  });
}

/** Run in a fresh, nonexecuting Node proof process at publication cutoff.
 * A stale resolver cache cannot renew a proof after a package export edit. */
export function verifyRuntimeProof(proof: RuntimeProof, session: ConfiguredSession): void {
  for (const before of proof.observations) {
    if (revision(before.path) !== before.revision) {
      fail(proof.at, `runtime metadata or executable changed at ${before.path}; retry the build`);
    }
  }
  if (
    resolveESM(proof.specifier, proof.importer, proof.at) !== proof.url ||
    (!proof.local && resolveESM(proof.originalSpecifier, proof.origin, proof.at) !== proof.url)
  ) {
    fail(proof.at, "runtime executable identity changed; retry the build");
  }
  if (proof.local) {
    verifyLocalProfile(session, proof);
  } else if (proof.conditional) {
    const configured = [
      ...new Set(session.base.parsedCommandLine.options.customConditions ?? []),
    ].sort();
    if (JSON.stringify(configured) !== JSON.stringify(proof.conditional.conditions.toSorted())) {
      fail(
        proof.at,
        "the selected native config changed its runtime condition profile; retry the build",
      );
    }
    for (const [specifier, importer] of [
      [proof.originalSpecifier, proof.origin],
      [proof.specifier, proof.importer],
    ]) {
      packageProfile(
        session,
        proof.origin,
        proof.exportName,
        specifier,
        importer,
        proof.url,
        proof.conditional.conditions,
        proof.at,
        proof.conditional.declaration,
      );
    }
  }
}
