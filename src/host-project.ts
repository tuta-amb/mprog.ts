/** Native builder view. TS resolves the very same .tmacro specifiers as the
 * caller project; here each declaration edge exposes the definition signature
 * (a Quote result), not the application's erased signature. Nothing executes. */
import { posix } from "node:path";
import * as ts from "typescript/ast";
import {
  API,
  type Checker,
  type Diagnostic,
  flattenDiagnosticMessage,
  ModuleKind,
  ModuleResolutionKind,
  type Symbol as NativeSymbol,
  type Program,
  type Signature,
} from "typescript/sync";
import { loadMetaDeclarations } from "./ambient.ts";
import { insertionPlan, type PeerInsertion } from "./author-peer-transport.ts";
import type { ResidualCallee } from "./capture-types.ts";
import { unsuppressedText } from "./compiler-proof.ts";
import type { OrdinaryDependency } from "./configured-host-loader.ts";
import type { AmbientRootBinding } from "./context-ambient-root.ts";
import { planResidualViews } from "./host-residual.ts";
import { firstProject, requireSourceFile } from "./native-project.ts";
import { createProjectFileSystem } from "./project-filesystem.ts";
import { type Projection, projectMacro } from "./projection.ts";
import type { RuntimeBinding } from "./runtime.ts";
import { SourceMap } from "./staging.ts";

const ROOT = "/__macro/source";
const PKG = "/__macro/node_modules/mprog.ts";
const META = `${PKG}/meta.d.ts`;
export interface HostSource {
  readonly key: string;
  readonly source: string;
  readonly projection: Projection;
  readonly path: string;
  readonly bridge: string;
  readonly callees?: ReadonlyMap<number, ResidualCallee>;
}
export function hostSources(definitions: ReadonlyMap<string, string>) {
  return new Map(
    [...definitions].map(([key, source]) => {
      const path = posix.join(ROOT, `${key}.ts`);
      const bridge = posix.join(ROOT, key.replace(/\.tmacro$/u, ".d.tmacro.ts"));
      return [key, { key, source, path, bridge, projection: projectMacro(source) }] as const;
    }),
  );
}
/** Additional evidence from native configured mapped source; closed projects
 * continue to use their own checked builder and caller declarations. */
export interface ConfiguredHostEvidence {
  ordinaryDependency(
    stmt: ts.ImportDeclaration,
    at: string,
    required: readonly (string | null)[],
  ): OrdinaryDependency;
  runtimeImport(
    identifier: ts.Identifier,
    symbol: NativeSymbol,
    at: string,
  ): RuntimeBinding | undefined;
  declaration(identifier: ts.Identifier): ts.FunctionDeclaration | undefined;
  unwrap(expression: ts.Expression): ts.Identifier | undefined;
  range(
    expression: ts.Expression,
    map: SourceMap,
  ):
    | {
        from: { start: number; stage: number };
        to: { start: number; stage: number };
      }
    | undefined;
  signature(
    builder: ts.FunctionDeclaration,
    selected: Signature,
    stage: "build" | "caller",
  ): boolean;
}
/** A synchronous borrow. Only certified source data may leave the callback. */
export interface HostAuthorPeer {
  readonly checker: Checker;
  readonly meta: Pick<ts.SourceFile, "fileName">;
  readonly program: Pick<Program, "getSourceFile" | "isSourceFileDefaultLibrary">;
  readonly ambientRoot?: (n: ts.Node) => AmbientRootBinding | undefined;
  diagnostics(): readonly Diagnostic[];
}
export interface HostProject extends Disposable {
  withAuthorPeer<T>(
    file: ts.SourceFile,
    edits: readonly PeerInsertion[],
    inspect: (peer: HostAuthorPeer) => T,
  ): T;
  recoverAuthorDiagnostics(
    file: ts.SourceFile,
  ): readonly { pos: number; code: number; message: string }[];
  readonly root: HostSource;
  readonly program: Program;
  readonly checker: Checker;
  readonly meta: ts.SourceFile;
  readonly metaSource: string;
  readonly reachable: readonly HostSource[];
  readonly configured?: ConfiguredHostEvidence;
  sourceOf(file: ts.SourceFile): HostSource | undefined;
  imported(specifier: ts.StringLiteral): HostSource | undefined;
}

function openGraph(
  sources: ReadonlyMap<string, HostSource>,
  entry: string,
  shims: ReadonlyMap<string, string> = new Map(),
  overlay?: { path: string; text: string },
): HostProject {
  const root = sources.get(entry);
  if (!root) {
    throw new Error(`Unknown macro module: ${entry}`);
  }
  const metaSource = loadMetaDeclarations();
  const entries: [string, string][] = [
    [META, metaSource],
    [
      `${PKG}/package.json`,
      JSON.stringify({
        name: "mprog.ts",
        type: "module",
        exports: { "./meta": { types: "./meta.d.ts" } },
      }),
    ],
  ];
  entries.push(...shims);
  for (const u of sources.values()) {
    entries.push(
      [u.path, overlay?.path === u.path ? overlay.text : u.projection.text],
      [u.bridge, `export * from ${JSON.stringify(`./${posix.basename(u.path)}`)};`],
    );
  }
  using lifetime = new DisposableStack();
  const api = lifetime.use(new API());
  const snap = lifetime.use(
    api.createSnapshot({
      fileSystem: createProjectFileSystem(entries),
      createPrograms: [
        {
          rootFiles: [root.path, META],
          compilerOptions: {
            strict: true,
            types: [],
            target: ts.ScriptTarget.ES2022,
            module: ModuleKind.ESNext,
            moduleResolution: ModuleResolutionKind.Bundler,
            noEmit: true,
            allowArbitraryExtensions: true,
            allowImportingTsExtensions: true,
          },
        },
      ],
    }),
  );
  const { program, checker } = firstProject(snap);
  const native = new Map<string, HostSource>();
  const bridges = new Map<string, HostSource>();
  const reachable: HostSource[] = [];
  for (const u of sources.values()) {
    const f = program.getSourceFile(u.path);
    if (f) {
      native.set(f.fileName, u);
      reachable.push(u);
    }
    const edge = program.getSourceFile(u.bridge);
    if (edge) {
      bridges.set(edge.fileName, u);
    }
  }
  const meta = requireSourceFile(program, META);
  const owned = lifetime.move();
  return {
    root,
    program,
    checker,
    meta,
    metaSource,
    reachable,
    sourceOf: (file: ts.SourceFile) => native.get(file.fileName),
    withAuthorPeer(file, edits, inspect) {
      const { text } = insertionPlan(file.text, edits);
      using peer = openGraph(sources, entry, shims, { path: file.fileName, text });
      return inspect({
        checker: peer.checker,
        meta: { fileName: meta.fileName },
        program: {
          getSourceFile: peer.program.getSourceFile,
          isSourceFileDefaultLibrary: peer.program.isSourceFileDefaultLibrary,
        },
        diagnostics: () => [
          ...peer.program.getSyntacticDiagnostics([file.fileName]),
          ...peer.program.getSemanticDiagnostics([file.fileName]),
        ],
      });
    },
    recoverAuthorDiagnostics(file) {
      const text = unsuppressedText(file);
      const unit = native.get(file.fileName);
      if (text === undefined || !unit) {
        return [];
      }
      using peer = openGraph(sources, entry, shims, { path: file.fileName, text });
      const map = new SourceMap(unit.projection.spans);
      return peer.program.getSemanticDiagnostics([file.fileName]).flatMap((d) => {
        const at = d.fileName === file.fileName && map.fromGenerated(d.pos);
        return at
          ? [{ pos: at.start, code: d.code, message: flattenDiagnosticMessage(d, "\n") }]
          : [];
      });
    },
    imported: (specifier: ts.StringLiteral) => {
      const file = checker
        .getSymbolAtLocation(specifier)
        ?.declarations[0]?.resolve()
        ?.getSourceFile();
      return file && (bridges.get(file.fileName) ?? native.get(file.fileName));
    },
    [Symbol.dispose]: () => owned.dispose(),
  };
}
export function openHostProject(
  sources: ReadonlyMap<string, HostSource>,
  entry: string,
): HostProject {
  using lifetime = new DisposableStack();
  const discovered = lifetime.use(openGraph(sources, entry));
  const views = planResidualViews(discovered, sources);
  if (!views) {
    const owned = lifetime.move();
    return { ...discovered, [Symbol.dispose]: () => owned.dispose() };
  }
  return openGraph(views.sources, entry, views.shims);
}
