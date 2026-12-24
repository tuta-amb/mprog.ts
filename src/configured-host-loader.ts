/** Trusted, synchronous ordinary ESM in one fresh configured build worker.
 * TypeScript supplies checked local edges and actual JS emit. Node resolves
 * executable package edges and links/evaluates every ordinary module itself. */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import {
  createRequire,
  findPackageJSON,
  isBuiltin,
  type ModuleHooks,
  registerHooks,
} from "node:module";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { types } from "node:util";
import * as ts from "typescript/ast";
import { type API, ModuleKind, type Project } from "typescript/sync";
import { namedValues } from "./configured-ambient-profile.ts";
import { verifyImportConditions } from "./configured-conditions.ts";
import { type HostLinkSource, verifyHostLink } from "./configured-host-link.ts";
import { type ConfiguredSession, isMarked, sameFile } from "./configured-native.ts";
import { hostedMapDelimiter } from "./source-map-address.ts";

export interface HostObservation {
  readonly path: string;
  readonly revision: string | null;
}
// A typed namespace covers all declarations. Every string, even "*", can
// name an individual ESM export. Runtime-only edges omit this evidence.
type Selection = readonly string[] | null;
export interface HostResolution {
  readonly names?: Selection;
  readonly specifier: string;
  readonly importer: string;
  readonly url: string;
}
export interface HostExecutableEvidence {
  readonly files: readonly HostObservation[];
  readonly resolutions: readonly HostResolution[];
}
export interface OrdinaryDependency {
  preflight(): void;
  load(): object;
}

function reject(at: string, reason: string): never {
  throw new Error(`${at}: configured ordinary build loader: ${reason}`);
}
function revision(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  if (!stat.isFile()) {
    throw new Error(`Ordinary executable proof requires a regular file: ${path}`);
  }
  return JSON.stringify([
    realpathSync(path),
    createHash("sha256").update(readFileSync(path)).digest("hex"),
  ]);
}
// Resolve the already checked absolute file, never its package specifier.
// Node chooses the module instance (including its symlink policy); TypeScript
// supplies the source, emit and relative edges for that exact physical input.
function checkedNodeFile(file: string, at: string): string {
  const authored = pathToFileURL(file);
  const selected = createRequire(authored).resolve(fileURLToPath(authored));
  if (realpathSync.native(selected) !== realpathSync.native(file)) {
    return reject(at, `Node no longer resolves the checked local source: ${file}`);
  }
  return selected;
}
function executionParent(
  session: ConfiguredSession,
  importer: string,
  names: Selection | undefined,
  at: string,
) {
  // A typed import in an ordinary TS helper runs from a real Node module.
  // Keep the original source as the checker owner, even if Node executes its
  // emit at a different path. Mapped builders retain their authored origin;
  // untyped transitive JS already starts from its resolved executable URL.
  const owner = names !== undefined && session.base.program.getSourceFile(importer);
  return owner && !owner.contentMapper && !owner.canonicalSourceFileName
    ? checkedNodeFile(owner.fileName, at)
    : importer;
}
function nodeResolve(specifier: string, importer: string, at: string): string {
  const parent = pathToFileURL(importer);
  const probe = "./mprog-native-ordinary-resolution-check.mjs";
  if (import.meta.resolve(probe, parent) !== new URL(probe, parent).href) {
    return reject(
      at,
      "Node --experimental-import-meta-resolve is required in the fresh build worker",
    );
  }
  let url: string;
  try {
    url = import.meta.resolve(specifier, parent);
  } catch (e) {
    return reject(at, `Node cannot resolve ${JSON.stringify(specifier)}: ${String(e)}`);
  }
  if (isBuiltin(url)) {
    return url;
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "file:" || parsed.search || parsed.hash) {
    return reject(at, "unsupported executable URL");
  }
  return parsed.href;
}
export function verifyHostObservations(
  evidence: HostExecutableEvidence,
  session: ConfiguredSession,
): void {
  for (const entry of evidence.files) {
    if (revision(entry.path) !== entry.revision) {
      throw new Error(`${entry.path}: an ordinary executable build dependency changed; retry.`);
    }
  }
  for (const entry of evidence.resolutions) {
    const parent = executionParent(session, entry.importer, entry.names, entry.importer);
    if (nodeResolve(entry.specifier, parent, entry.importer) !== entry.url) {
      throw new Error(`${entry.importer}: ordinary executable module resolution changed; retry.`);
    }
    if (!isBuiltin(entry.url)) {
      verifyImportConditions(
        entry.specifier,
        parent,
        entry.url,
        session.base.parsedCommandLine.options.customConditions ?? [],
        entry.importer,
        (actual) =>
          session.verifyImportProfile(
            entry.specifier,
            entry.importer,
            actual,
            entry.importer,
            entry.names !== undefined,
            entry.names ?? undefined,
          ),
      );
    }
  }
}
interface Link {
  readonly url: string;
  readonly local: boolean;
}
interface PlannedModule {
  readonly url: string;
  readonly text: string;
  readonly edges: Map<string, Link>;
  readonly source?: ts.SourceFile;
  verifiedNames?: Set<string>;
}
function relativeSpecifier(text: string) {
  return text.startsWith("./") || text.startsWith("../");
}

function unionNames(a: Selection | undefined, b: Selection) {
  if (a === undefined) {
    return b;
  }
  return a && b ? [...new Set([...a, ...b])].sort() : null;
}
function staticEdges(api: API, path: string, text: string, at: string) {
  using parsed = api.createSourceFile(path, text);
  const edges = new Map<string, Selection>();
  function visit(n: ts.Node, inFunction = false) {
    // Native require(ESM) has a different return value for the special
    // module.exports export. Do not accept that compatibility namespace.
    if (
      ts.isExportAssignment(n) ||
      n.getModifiers()?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ||
      ((ts.isExportSpecifier(n) || ts.isNamespaceExport(n)) && n.name.text === "default")
    ) {
      reject(
        at,
        "default-export ESM is outside the native named-only synchronous namespace profile",
      );
    }
    if ((ts.isExportSpecifier(n) || ts.isNamespaceExport(n)) && n.name.text === "module.exports") {
      reject(at, "unsupported ESM module.exports override");
    }
    if (
      !inFunction &&
      (ts.isAwaitExpression(n) ||
        (ts.isForOfStatement(n) && n.awaitModifier) ||
        (ts.isVariableDeclarationList(n) &&
          (n.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing))
    ) {
      reject(at, "top-level await is outside this synchronous ESM profile");
    }
    if (
      ts.isCallExpression(n) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    ) {
      reject(at, "dynamic import or require is outside the checked static ESM profile");
    }
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) {
      if (n.attributes || !ts.isStringLiteral(n.moduleSpecifier)) {
        reject(at, "unsupported ordinary ESM import attributes or module specifier");
      }
      const name = n.moduleSpecifier.text;
      edges.set(name, unionNames(edges.get(name), namedValues(n) ?? null));
    }
    n.forEachChild((child) =>
      visit(child, inFunction || (ts.isFunctionLike(n) && !ts.isComputedPropertyName(child))),
    );
  }
  visit(parsed.sourceFile);
  return edges;
}

/** No module is evaluated during plan/preflight. Exact checked local
 * native emit is supplied in memory; ordinary package bytes and scopes are
 * observed before Node ever links the dependency graph. */
export class ConfiguredHostLoader implements Disposable {
  readonly #files = new Map<string, string | null>();
  readonly #resolutions = new Map<string, HostResolution>();
  readonly #modules = new Map<string, PlannedModule>();
  readonly #session: ConfiguredSession;
  readonly #api: API;
  readonly #project: Project;
  #hooks: ModuleHooks | undefined;
  #bytes = 0;
  constructor(session: ConfiguredSession) {
    this.#session = session;
    this.#api = session.api;
    this.#project = session.base;
  }

  #observe(path: string) {
    const name = resolve(path);
    const value = revision(name);
    if (this.#files.has(name) && this.#files.get(name) !== value) {
      throw new Error(`${name}: ordinary executable dependency changed during proof`);
    }
    this.#files.set(name, value);
    return value;
  }
  #read(path: string) {
    const expected = this.#observe(path);
    if (expected === null) {
      throw new Error(`${path}: missing ordinary executable proof input`);
    }
    const bytes = readFileSync(path);
    const actual = JSON.stringify([
      realpathSync(path),
      createHash("sha256").update(bytes).digest("hex"),
    ]);
    if (expected !== actual) {
      throw new Error(`${path}: ordinary executable file changed while reading`);
    }
    return bytes.toString("utf8");
  }
  #scope(path: string) {
    // Node identifies the actual scope. Record its bytes and the missing
    // nearer manifests that could change it; this walk is not a resolver.
    const native = findPackageJSON(pathToFileURL(path));
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      if (basename(dir).toLowerCase() === "node_modules") {
        break;
      }
      const manifest = resolve(dir, "package.json");
      if (this.#observe(manifest) !== null) {
        // Compare the OS paths of existing scopes only. Keep observations
        // on the original lookup paths, including absent nearer manifests.
        if (!native || realpathSync.native(native) !== realpathSync.native(manifest)) {
          throw new Error(
            `${path}: native package scope changed while validating ordinary helper (Node selected ${native ?? "(none)"}, observed ${manifest})`,
          );
        }
        const parsed = JSON.parse(this.#read(manifest)) as { type?: string };
        return { dir, type: parsed.type };
      }
      if (dirname(dir) === dir) {
        break;
      }
    }
    if (native) {
      throw new Error(`${path}: native package scope is not the verified physical scope`);
    }
  }
  #resolve(specifier: string, importer: string, at: string, names?: Selection) {
    const parent = executionParent(this.#session, importer, names, at);
    const url = nodeResolve(specifier, parent, at);
    if (!isBuiltin(url)) {
      // One physical package may contain distinct, individually well-typed
      // editions. Its parent directory or a matching URL is not a condition
      // witness for the declaration admitted by the configured checker.
      verifyImportConditions(
        specifier,
        parent,
        url,
        this.#project.parsedCommandLine.options.customConditions ?? [],
        at,
        (actual) =>
          this.#session.verifyImportProfile(
            specifier,
            importer,
            actual,
            at,
            names !== undefined,
            names ?? undefined,
          ),
      );
    }
    const key = JSON.stringify([specifier, importer]);
    const prior = this.#resolutions.get(key);
    if (prior && prior.url !== url) {
      reject(at, "native Node executable resolution changed");
    }
    const selected = names === undefined ? prior?.names : unionNames(prior?.names, names);
    this.#resolutions.set(key, {
      specifier,
      importer,
      url,
      ...(selected !== undefined && { names: selected }),
    });
    return url;
  }
  #remember(url: string, text: string, at: string, source?: ts.SourceFile) {
    this.#bytes += Buffer.byteLength(text);
    if (this.#modules.size >= 512 || this.#bytes > 16 * 1024 * 1024) {
      reject(at, "ordinary executable graph exceeds its checked source budget");
    }
    const module = { url, text, source, edges: new Map<string, Link>() };
    this.#modules.set(url, module);
    return module;
  }
  #external(url: string, at: string): Link {
    if (isBuiltin(url)) {
      return { url, local: false };
    }
    const prior = this.#modules.get(url);
    if (prior) {
      if (prior.source) {
        return reject(
          at,
          `one Node module cannot be both local TypeScript emit and a package executable: ${url}`,
        );
      }
      return { url, local: false };
    }
    const file = fileURLToPath(url);
    if (this.#observe(file) === null) {
      return reject(at, `missing executable ${file}`);
    }
    const scope = this.#scope(file);
    if (!file.endsWith(".mjs") && !(file.endsWith(".js") && scope?.type === "module")) {
      return reject(at, `unsupported CommonJS or unknown ESM format: ${file}`);
    }
    const text = this.#read(file);
    const checked = staticEdges(this.#api, file, text, at);
    const module = this.#remember(url, text, at);
    for (const specifier of checked.keys()) {
      const target = this.#resolve(specifier, file, at);
      module.edges.set(specifier, this.#external(target, at));
    }
    return { url, local: false };
  }
  #nativeEdge(spec: ts.StringLiteralLikeNode, at: string) {
    const { program } = this.#project;
    const native = program.getResolvedModuleFromModuleSpecifier(spec);
    const direct = native && program.getSourceFile(native.resolvedFileName);
    if (
      !native ||
      !direct ||
      !sameFile(native.resolvedFileName, direct.fileName) ||
      direct.contentMapper ||
      direct.canonicalSourceFileName
    ) {
      return reject(
        at,
        `no physical checked ordinary declaration for ${JSON.stringify(spec.text)}`,
      );
    }
    return direct;
  }
  #link(spec: ts.StringLiteralLikeNode, origin: string, at: string, names: Selection): Link {
    const { program } = this.#project;
    if (isBuiltin(spec.text)) {
      const builtin = this.#resolve(spec.text, origin, at);
      // Native configured static checking owns actual ambient builtin types.
      return { url: builtin, local: false };
    }
    const target = this.#nativeEdge(spec, at);
    const metadata = program.getSourceFileMetadata(target.fileName);
    if (!target.isDeclarationFile && !metadata?.isFromExternalLibrary) {
      if (!relativeSpecifier(spec.text)) {
        return reject(at, "ordinary local modules need an actual native relative ESM edge");
      }
      return this.#local(target, at);
    }
    const url = this.#resolve(spec.text, origin, at, names);
    if (!url.startsWith("file:")) {
      return reject(at, "direct ordinary package binding needs a file-backed ESM namespace");
    }
    const scope = this.#scope(fileURLToPath(url));
    if (
      !metadata?.packageJsonDirectory ||
      !scope ||
      realpathSync.native(metadata.packageJsonDirectory) !== realpathSync.native(scope.dir)
    ) {
      return reject(
        at,
        "native declaration and Node executable resolve to different physical package scopes",
      );
    }
    return this.#external(url, at);
  }
  #local(source: ts.SourceFile, at: string): Link {
    const url = pathToFileURL(checkedNodeFile(source.fileName, at)).href;
    const prior = this.#modules.get(url);
    if (prior) {
      if (prior.source !== source) {
        return reject(
          at,
          prior.source
            ? `distinct native TypeScript sources ${prior.source.fileName} and ${source.fileName} select one Node module: ${url}; use one import path`
            : `native TypeScript source ${source.fileName} shares its Node module with a package executable: ${url}`,
        );
      }
      return { url, local: true };
    }
    const { program } = this.#project;
    if (program.getSourceFileMetadata(source.fileName)?.impliedNodeFormat !== ModuleKind.ESNext) {
      return reject(at, `unsupported CommonJS or unknown native ESM format: ${source.fileName}`);
    }
    if (
      this.#observe(source.fileName) === null ||
      this.#read(source.fileName) !== source.originalText
    ) {
      return reject(at, `native checked source revision changed: ${source.fileName}`);
    }
    this.#scope(source.fileName);
    if (source.statements.some((stmt) => ts.isImportDeclaration(stmt) && isMarked(stmt))) {
      return reject(
        at,
        "ordinary executable helpers cannot have marked macro calls in this profile",
      );
    }
    // This is private build-time JS, never an application product. A hosted
    // public map route need not make an otherwise valid helper unexecutable.
    const selected = [source.fileName];
    using localMap = hostedMapDelimiter(this.#project, selected)
      ? this.#session.open([], "authoring", true)
      : undefined;
    const emitter = localMap ? this.#session.select(localMap).program : program;
    const emit = emitter.getJavaScriptEmit(selected);
    const js = [...emit.outputFiles].filter(
      ([path, f]) =>
        /\.m?js$/u.test(path) && f.sourceFileName && sameFile(f.sourceFileName, source.fileName),
    );
    if (emit.emitSkipped || emit.diagnostics.length || js.length !== 1) {
      return reject(at, `no exact native ESM output for ${source.fileName}`);
    }
    const [path, file] = js[0];
    const checked = staticEdges(this.#api, path, file.text, at);
    const module = this.#remember(url, file.text, at, source);
    // Native output decides which imports remain. A supported emitted edge
    // must have an actual matching checked source import, never a guessed
    // sibling output or a TS path-only alias.
    for (const [specifier, names] of checked) {
      const candidates = source.imports.filter(
        (n): n is ts.StringLiteralLikeNode => ts.isStringLiteralLikeNode(n) && n.text === specifier,
      );
      if (candidates.length === 0) {
        return reject(at, `native emit introduced or rewrote unsupported edge ${specifier}`);
      }
      let link: Link | undefined;
      for (const candidate of candidates) {
        const current = this.#link(candidate, source.fileName, at, names);
        if (link && (link.url !== current.url || link.local !== current.local)) {
          return reject(at, "ambiguous native ordinary edge");
        }
        link = current;
      }
      if (link) {
        module.edges.set(specifier, link);
      }
    }
    return { url, local: true };
  }

  #verifyLink(root: string, required: readonly string[], at: string) {
    const entry = this.#modules.get(root);
    if (!entry) {
      return reject(at, "an ordinary builder import must have a file-backed native ESM namespace");
    }
    if (pathToFileURL(checkedNodeFile(fileURLToPath(root), at)).href !== root) {
      return reject(at, "the native synchronous loader selects a different executable entry");
    }
    const verified = entry.verifiedNames;
    if (verified && required.every((name) => verified.has(name))) {
      return;
    }
    const closure = new Map<string, PlannedModule>();
    const visit = (url: string) => {
      const m = this.#modules.get(url);
      if (!m || closure.has(url)) {
        return;
      }
      closure.set(url, m);
      for (const edge of m.edges.values()) {
        visit(edge.url);
      }
    };
    visit(root);
    const sources: HostLinkSource[] = [...closure.values()].map((m) => ({
      url: m.url,
      text: m.text,
      edges: [...m.edges].map(([name, e]) => [name, e.url]),
    }));
    verifyHostLink(root, sources, required, at);
    entry.verifiedNames = new Set([...(verified ?? []), ...required]);
  }

  dependency(
    stmt: ts.ImportDeclaration,
    at: string,
    required: readonly (string | null)[],
  ): OrdinaryDependency {
    if (
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      stmt.attributes ||
      stmt.importClause?.phaseModifier
    ) {
      return reject(at, "unsupported ordinary executable import attributes or phase");
    }
    const spec = stmt.moduleSpecifier;
    const origin = stmt.getSourceFile().canonicalSourceFileName ?? stmt.getSourceFile().fileName;
    let planned: Link | undefined;
    return {
      preflight: () => {
        if (!process.features.require_module) {
          return reject(at, "native synchronous ESM loading is disabled");
        }
        if (planned) {
          return;
        }
        if (
          this.#project.program.getModeForUsageLocation(stmt.getSourceFile().fileName, spec) ===
          ModuleKind.CommonJS
        ) {
          return reject(at, "CommonJS is not the native ordinary ESM import profile");
        }
        const priorModules = new Set(this.#modules.keys());
        const priorFiles = new Map(this.#files);
        const priorResolutions = new Map(this.#resolutions);
        const priorBytes = this.#bytes;
        let link: Link;
        try {
          const names = [...new Set(required.filter((name) => name !== null))].sort();
          link = this.#link(spec, origin, at, required.includes(null) ? null : names);
          this.#verifyLink(link.url, names, at);
        } catch (e) {
          for (const url of this.#modules.keys()) {
            if (!priorModules.has(url)) {
              this.#modules.delete(url);
            }
          }
          this.#files.clear();
          for (const [k, v] of priorFiles) {
            this.#files.set(k, v);
          }
          this.#resolutions.clear();
          for (const [k, v] of priorResolutions) {
            this.#resolutions.set(k, v);
          }
          this.#bytes = priorBytes;
          throw e;
        }
        planned = link;
      },
      load: () => {
        if (!planned) {
          return reject(at, "ordinary dependency was not certified before initialization");
        }
        verifyHostObservations(this.observations(), this.#session);
        if (!this.#hooks) {
          this.#hooks = registerHooks({
            resolve: (specifier, context, next) => {
              const edge = context.parentURL
                ? this.#modules.get(context.parentURL)?.edges.get(specifier)
                : undefined;
              if (edge?.local) {
                return { url: edge.url, format: "module", shortCircuit: true };
              }
              const resolved = next(specifier, context);
              // An ordinary root is required by its certified absolute file;
              // do not fall through to Node's raw .ts loader on a mismatch.
              const entry = isAbsolute(specifier) ? pathToFileURL(specifier).href : undefined;
              const expected = edge?.url ?? (entry && this.#modules.has(entry) ? entry : undefined);
              if (expected && resolved.url !== expected) {
                reject(at, "native executable resolution changed after preflight");
              }
              return resolved;
            },
            load: (url, context, next) => {
              const module = this.#modules.get(url);
              if (module) {
                return { source: module.text, format: "module", shortCircuit: true };
              }
              return next(url, context);
            },
          });
        }
        // Resolution was import-conditioned. Passing the certified absolute
        // ESM file to the native synchronous loader does not reselect package
        // exports with the require condition. Node supplies the real namespace.
        const namespace: unknown = createRequire(pathToFileURL(origin))(fileURLToPath(planned.url));
        if (!types.isModuleNamespaceObject(namespace)) {
          return reject(at, "native ordinary loader did not return an ESM namespace");
        }
        return namespace as object;
      },
    };
  }
  observations(): HostExecutableEvidence {
    return {
      files: [...this.#files].map(([path, revision]) => ({ path, revision })),
      resolutions: [...this.#resolutions.values()],
    };
  }
  [Symbol.dispose]() {
    this.#hooks?.deregister();
    this.#hooks = undefined;
  }
}
