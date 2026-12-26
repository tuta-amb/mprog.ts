import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import * as ast from "typescript/ast";
import { createFileSystemLayer } from "typescript/fs";
import {
  API,
  type Checker,
  type Diagnostic,
  formatDiagnostics,
  ModuleKind,
  ModuleResolutionKind,
  NodeBuilderFlags,
  type Project,
  SignatureKind,
  type Snapshot,
  SymbolFlags,
  TypeFlags,
  TypeFormatFlags,
  TypePredicateKind,
} from "typescript/sync";
import { type CaptureEdit, CaptureLedger } from "./capture.ts";
import type { RenderedExpression } from "./capture-types.ts";
import type { SelectArrayPeer } from "./captured-array.ts";
import {
  type CallableUse,
  erasedCallableDeclarations,
  owningTypeQuery,
} from "./compiler-callable.ts";
import { ConstantAdmissionError } from "./compiler-constants.ts";
import {
  type CheckedContext,
  offsetContext,
  privateContextDiagnostics,
  rebaseContext,
  trimNeverContext,
  verifyQuoteContexts,
} from "./compiler-context.ts";
import { type MacroApplication, nextInvocation } from "./compiler-demand.ts";
import { checkDependencies } from "./compiler-evidence.ts";
import { literalSpecifier, needsValueBoundary } from "./compiler-expression.ts";
import { NativeObservations } from "./compiler-observations.ts";
import {
  callAt,
  checkedResultOperand,
  inferredObjectSurface,
  resultWitnessPrefix,
  returnsNever,
  unsuppressedText,
  verifyBoundaries,
} from "./compiler-proof.ts";
import { publicTypeBoundary } from "./compiler-public-types.ts";
import { publishedTypes, type ReadPublication } from "./compiler-published.ts";
import { reflect } from "./compiler-reflect.ts";
import { linkResiduals } from "./compiler-residual.ts";
import { callerResultType, portableTypeRecipe } from "./compiler-result.ts";
import { type PendingResult, rebaseResults } from "./compiler-result-stack.ts";
import type {
  CompileResult,
  CompilerOptions,
  PreparedMacroModule,
  ReflectedType,
} from "./compiler-types.ts";
import { retainsOrdinaryPeerInputs } from "./configured-author-peer.ts";
import { ConfiguredImports, unusedMarkedImports } from "./configured-links.ts";
import {
  type ConfiguredSession,
  location as configuredLocation,
  resolveMacroImport,
} from "./configured-native.ts";
import type { discoverApplication } from "./configured-project.ts";
import type { RuntimeEdge } from "./configured-runtime.ts";
import { type ContextMode, type ContextRendering, renderQuoteContexts } from "./context-render.ts";
import { MacroDefinitionError } from "./definition-diagnostic.ts";
import { preservesGlobalAt } from "./global-binding.ts";
import { isEditorCompanion } from "./mapper-stage.ts";
import { firstProject, requireSourceFile } from "./native-project.ts";
import { createProjectFileSystem } from "./project-filesystem.ts";
import type { MapProvenance } from "./source-map-provenance.ts";
import { needsStatementSeparator } from "./statement-list.ts";
import {
  captureInlineType,
  inlineCallableType,
  nativeOutputKeys,
  verifyTypeOccurrences,
} from "./type-proof.ts";
import type { TypeOccurrence } from "./type-recipe.ts";

export type * from "./compiler-types.ts";

const virtualRoot = resolve(process.cwd(), ".staged-project");
const closedAbs = (key: string) => resolve(virtualRoot, key);
const closedKey = (file: string) => relative(virtualRoot, file).split(sep).join("/");
function key(input: string) {
  const p = posix.normalize(input.replaceAll("\\", "/"));
  if (
    !p ||
    p === "." ||
    isAbsolute(p) ||
    /^[a-z]:/i.test(p) ||
    p === ".." ||
    p.startsWith("../") ||
    p.includes("\0")
  ) {
    throw new Error(`Expected a project-relative file path: ${input}`);
  }
  return p;
}
const closedShimPath = (s: string) => s.replace(/\.tmacro$/, ".d.tmacro.ts");
function closedLocation(node: ast.Node, message: string): Error {
  const sf = node.getSourceFile();
  const lc = sf.getLineAndCharacterOfPosition(node.getStart());
  return new Error(`${closedKey(sf.fileName)}:${lc.line + 1}:${lc.character + 1}: ${message}`);
}
interface MacroImport {
  local: number;
  binding: ast.Identifier;
  importStart: number;
  name: string;
  module: string;
}
interface Scan {
  file: string;
  source: string;
  roots: MacroApplication[];
  calls: Map<ast.CallExpression, MacroApplication>;
  annotations: CaptureEdit[];
  imports: CaptureEdit[];
  typeQueries: CallableUse[];
  names: Set<string>;
}
function edited(text: string, edits: readonly CaptureEdit[]) {
  let cursor = text.length;
  const pieces: string[] = [];
  for (const { start, end, text: replacement } of [...edits].sort((a, b) => b.start - a.start)) {
    if (end > cursor || start > end) {
      throw new Error("Overlapping compiler edits");
    }
    pieces.push(text.slice(end, cursor), replacement);
    cursor = start;
  }
  pieces.push(text.slice(0, cursor));
  return pieces.reverse().join("");
}
function inspect(
  file: string,
  source: string,
  sf: ast.SourceFile,
  c: Checker,
  scope?: { readonly start: number; readonly end: number },
  native?: Project,
): Scan {
  const at = native ? configuredLocation : closedLocation;
  const names = new Set<string>();
  const bindings = new Map<number, MacroImport>();
  const spellings = new Set<string>();
  const plan: Scan = {
    file,
    source,
    roots: [],
    calls: new Map(),
    annotations: [],
    imports: [],
    typeQueries: [],
    names,
  };
  for (const stmt of sf.statements) {
    if (!ast.isImportDeclaration(stmt) || !ast.isStringLiteral(stmt.moduleSpecifier)) {
      continue;
    }
    const spec = stmt.moduleSpecifier.text;
    const macro = stmt.attributes?.attributes.some(
      (a) => a.name.text === "type" && ast.isStringLiteral(a.value) && a.value.text === "macro",
    );
    if (!macro) {
      if (!native && spec.endsWith(".tmacro")) {
        throw at(stmt, 'Import a .tmacro module with { type: "macro" }');
      }
      continue;
    }
    if (!native && (!/^\.\.?\//.test(spec) || !spec.endsWith(".tmacro"))) {
      throw at(stmt, "Use a relative .tmacro file for macro imports");
    }
    const module = native
      ? resolveMacroImport(native, stmt).key
      : key(posix.join(posix.dirname(file), spec));
    const clause = stmt.importClause;
    const list = clause?.namedBindings;
    if (!clause || clause.name || clause.phaseModifier || !list || !ast.isNamedImports(list)) {
      throw at(stmt, "Use named value imports for macros");
    }
    for (const elem of list.elements) {
      if (elem.isTypeOnly) {
        throw at(elem, "A macro must be imported as a value");
      }
      const sym = c.getSymbolAtLocation(elem.name);
      if (!sym) {
        throw at(elem, "Cannot resolve macro import");
      }
      const imp = {
        local: sym.id,
        binding: elem.name,
        importStart: stmt.getStart(),
        name: (elem.propertyName ?? elem.name).text,
        module,
      };
      bindings.set(sym.id, imp);
      spellings.add(elem.name.text);
    }
    plan.imports.push({ start: stmt.getStart(), end: stmt.end, text: "export {};" });
  }
  function visit(n: ast.Node, underMacro: boolean): void {
    if (scope && (n.getStart() < scope.start || n.end > scope.end)) {
      if (ast.isIdentifier(n)) {
        names.add(n.text);
      }
      n.forEachChild((child) => visit(child, false));
      return;
    }
    if (ast.isImportDeclaration(n)) {
      return;
    }
    if (
      !native &&
      ast.isExportDeclaration(n) &&
      n.moduleSpecifier &&
      ast.isStringLiteral(n.moduleSpecifier) &&
      n.moduleSpecifier.text.endsWith(".tmacro")
    ) {
      throw at(n, "Cannot re-export a compile-time module at runtime");
    }
    if (
      ast.isCallExpression(n) &&
      !native &&
      n.expression.kind === ast.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      literalSpecifier(n.arguments[0])?.endsWith(".tmacro")
    ) {
      throw at(n, "Cannot dynamically import a compile-time module at runtime");
    }
    if (ast.isIdentifier(n)) {
      names.add(n.text);
      if (!spellings.has(n.text)) {
        return;
      }
      const parent = n.parent;
      // Property-access keys, labels, and declarations are not references to an imported function.
      const sym = ast.isShorthandPropertyAssignment(parent)
        ? c.getShorthandAssignmentValueSymbol(parent)
        : c.getSymbolAtLocation(n);
      if (
        ast.isQualifiedName(parent) &&
        parent.left === n &&
        isEditorCompanion(parent.right.text)
      ) {
        // The editor companion is intentionally absent from the execution
        // shim. Native recovery can return an error symbol here under a
        // suppression directive. Resolve the actual scoped alias by the
        // native qualification's meaning, not by its spelling: an ordinary
        // local namespace/value shadow must keep its own properties.
        const meaning = owningTypeQuery(n) ? SymbolFlags.Value : SymbolFlags.Namespace;
        const scoped = c.resolveName(n.text, meaning | SymbolFlags.Alias, n);
        if (scoped && bindings.has(scoped.id)) {
          throw at(parent.right, "The mapper's private editor signature is not application syntax");
        }
      }
      const imported = sym && bindings.get(sym.id);
      if (imported && !(ast.isCallExpression(parent) && parent.expression === n)) {
        const query = owningTypeQuery(n);
        if (!query) {
          throw at(n, "A macro binding must be called directly or named in an erased type query");
        }
        plan.typeQueries.push({
          local: imported.binding,
          query,
          importStart: imported.importStart,
        });
      }
      return;
    }
    const symbol =
      ast.isCallExpression(n) && ast.isIdentifier(n.expression) && spellings.has(n.expression.text)
        ? c.getSymbolAtLocation(n.expression)
        : undefined;
    const imp = symbol && bindings.get(symbol.id);
    if (!imp || !ast.isCallExpression(n)) {
      n.forEachChild((child) => visit(child, underMacro));
      return;
    }
    const call = { node: n, imp };
    plan.calls.set(n, call);
    if (!underMacro) {
      plan.roots.push(call);
    }
    const spread = n.arguments.find(ast.isSpreadElement);
    if (spread) {
      throw at(
        spread,
        "A macro call cannot spread an application value; supply individual operands",
      );
    }
    if (n.questionDotToken) {
      throw at(n, "Optional macro invocation is not supported");
    }
    const d = n.parent;
    if (
      ast.isVariableDeclaration(d) &&
      d.initializer === n &&
      !d.type &&
      ast.isIdentifier(d.name)
    ) {
      const returnType = c.getTypeAtLocation(n);
      const predicate = c.getSignaturesOfType(returnType, SignatureKind.Call).some((sig) => {
        const p = c.getTypePredicateOfSignature(sig);
        return (
          p?.kind === TypePredicateKind.AssertsIdentifier ||
          p?.kind === TypePredicateKind.AssertsThis
        );
      });
      if (predicate) {
        plan.annotations.push({
          start: d.name.end,
          end: d.name.end,
          text: `: ${c.typeToString(returnType, n, TypeFormatFlags.NoTruncation)}`,
        });
      }
    }
    n.forEachChild((child) => visit(child, true));
  }
  visit(sf, false);
  return plan;
}

/** Internal project-profile seam. The installable in-memory API remains closed; only
 * the configured worker supplies these native project/host capabilities. */
interface ConfiguredExpansion extends Pick<CompilerOptions, "maxRounds" | "reportPhase"> {
  readonly session: ConfiguredSession;
  readonly graph: ReturnType<typeof discoverApplication>;
  readonly finish?: (
    project: Project,
    imports: readonly RuntimeEdge[],
    provenance: () => MapProvenance,
  ) => void;
  readonly prepareModule: NonNullable<CompilerOptions["prepareModule"]>;
}
export async function compileProject(
  options: CompilerOptions | ConfiguredExpansion,
): Promise<CompileResult> {
  const native = "session" in options ? options : undefined;
  const closed = "entry" in options ? options : undefined;
  const entry = closed && key(closed.entry);
  const abs = native ? (name: string) => name : closedAbs;
  const relativeKey = native
    ? (path: string) => native.session.base.program.getSourceFile(path)?.fileName ?? path
    : closedKey;
  const shimPath = native ? (name: string) => name : closedShimPath;
  const select = native?.session.select ?? firstProject;
  const at = native ? configuredLocation : closedLocation;
  const budget = options.maxRounds ?? 32;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 1024) {
    throw new Error("maxRounds must be an integer between 1 and 1024");
  }
  const sources = new Map<string, string>();
  const definitions = new Map<string, string>();
  // Applications in distinct files have observable builder order. Use normalized
  // project keys, never the caller's object enumeration or the process's locale.
  const inputs = native
    ? [...native.graph.sources, ...native.graph.definitions]
    : Object.entries(closed?.files ?? {}).map(([raw, text]) => [key(raw), text] as const);
  inputs.sort(([a], [b]) => {
    if (a === b) {
      return 0;
    }
    return a < b ? -1 : 1;
  });
  for (const [path, text] of inputs) {
    const definition = native ? native.graph.definitions.has(path) : path.endsWith(".tmacro");
    const map = definition ? definitions : sources;
    if (map.has(path)) {
      throw new Error(`Duplicate project path: ${path}`);
    }
    map.set(path, text);
  }
  if (entry !== undefined) {
    if (!sources.has(entry)) {
      throw new Error(`Missing TypeScript entry: ${entry}`);
    }
    for (const f of definitions.keys()) {
      if (sources.has(shimPath(f))) {
        throw new Error(`Macro declaration shim collides with project input: ${shimPath(f)}`);
      }
    }
  }
  const modules = new Map<string, PreparedMacroModule>();
  using registry = options.prepareModule
    ? undefined
    : (await import("./macro-module.ts")).createMacroRegistry(definitions);
  const prepare =
    options.prepareModule ??
    ((file: string) => {
      if (!registry) {
        throw new Error("Missing default macro registry");
      }
      return registry.prepare(file);
    });
  using lifetime = new DisposableStack();
  const api = native?.session.api ?? lifetime.use(new API());
  const compilerOptions = native?.session.base.parsedCommandLine.options ?? {
    strict: true,
    target: ast.ScriptTarget.ES2022,
    module: ModuleKind.ESNext,
    moduleResolution: ModuleResolutionKind.Bundler,
    rewriteRelativeImportExtensions: true,
    allowArbitraryExtensions: true,
    types: [],
    skipLibCheck: false,
  };
  using publicResolver = api.createModuleResolver(compilerOptions);
  const ledger = new CaptureLedger();
  const ambient = native && { author: native.session.base, retained: native.graph.sources };
  const observations = new NativeObservations(ledger);
  const revised = new Set<string>();
  const nativePaths = new Map<string, ast.SourceFile["fileName"]>();
  const diagnostics = (ds: readonly Diagnostic[]) => {
    if (!ds.length) {
      return;
    }
    const mapped = ds.map((diagnostic) => {
      const file = diagnostic.fileName && relativeKey(diagnostic.fileName);
      if (!file || !revised.has(file)) {
        return diagnostic;
      }
      const p = ledger.origin(file, diagnostic.pos);
      return {
        ...diagnostic,
        fileName: nativePaths.get(p.file) ?? diagnostic.fileName,
        startPosition: { line: p.line - 1, character: p.column - 1 },
      };
    });
    throw new Error(
      formatDiagnostics(mapped, {
        getCurrentDirectory: () => (native ? dirname(native.session.config) : virtualRoot),
        getCanonicalFileName: (file) => api.getCanonicalFileName(file),
        getNewLine: () => api.getNewLine(),
      }).trim(),
    );
  };
  // An outer result must remain unsealed until its surviving descendants
  // settle. Checking only a hypothetical child's public call loses flow effects.
  const pending: PendingResult[] = [];
  const liveContexts = new Map<string, CheckedContext[]>();
  const dirtyContexts = new Set<string>();
  function invalidateContexts() {
    for (const [owner, occurrences] of liveContexts) {
      if (occurrences.length) {
        dirtyContexts.add(owner);
      }
    }
  }
  function apply(file: string, changes: readonly CaptureEdit[], expanding = false) {
    const source = sources.get(file);
    if (source === undefined) {
      throw new Error(`Missing project source: ${file}`);
    }
    const text = edited(source, changes);
    rebaseResults(pending, file, changes);
    ledger.apply(file, changes);
    const contexts = liveContexts.get(file);
    if (contexts?.length) {
      liveContexts.set(
        file,
        contexts.flatMap((c) => rebaseContext(c, changes, expanding) ?? []),
      );
    }
    // A different file's expansion can change a native exported signature
    // observed by an unchanged quote body.
    invalidateContexts();
    revised.add(file);
    sources.set(file, text);
  }
  // Distinct from the result's lifetime: certify an insertion before a nested
  // residual can shift its ranges. Any later transport is a ledger capture.
  let objectSurface: { file: string; start: number; end: number } | undefined;
  let unwrappedNever:
    | Pick<PendingResult, "file" | "start" | "end" | "prefix" | "suffix">
    | undefined;
  let residualBatch: ReturnType<typeof linkResiduals>;
  const runtimeImports = native && new ConfiguredImports();
  let typeBatch:
    | {
        file: string;
        start: number;
        original: { start: number; end: number };
        uses: readonly TypeOccurrence[];
      }
    | undefined;
  const anchor = (node: ast.Node, at?: number) => ledger.declarationId(node, at);
  let rounds = 0;
  let erased = false;
  let authoredDeclarationsChecked = false;
  while (true) {
    const entries: [string, string][] = [...sources]
      .filter(([k]) => !native || revised.has(k))
      .map(([k, v]) => [abs(k), v]);
    if (!erased && !native) {
      for (const k of definitions.keys()) {
        entries.push([abs(shimPath(k)), modules.get(k)?.shim ?? "export {};"]);
      }
    }
    // A reopened proof belongs to the stage in which it was recorded, even
    // if the application graph has since discarded its build-only roots.
    const stageView = erased ? "application" : "authoring";
    const open = (rows: readonly [string, string][], declarationMaps = false) => {
      if (native) {
        return native.session.open(rows, stageView, declarationMaps);
      }
      if (!entry) {
        throw new Error("No closed project entry.");
      }
      return api.createSnapshot({
        fileSystem: createProjectFileSystem([...rows]),
        createPrograms: [
          {
            rootFiles: [abs(entry)],
            compilerOptions: declarationMaps
              ? {
                  ...compilerOptions,
                  declaration: true,
                  declarationMap: true,
                  sourceRoot: "",
                  mapRoot: undefined,
                }
              : compilerOptions,
          },
        ],
      });
    };
    using snap = open(entries);
    const project = select(snap);
    const { program, checker } = project;
    const live = [...sources].flatMap(([file, text]) => {
      const parsed = program.getSourceFile(abs(file));
      return parsed ? [{ file, text, parsed }] : [];
    });
    for (const { file, parsed } of live) {
      nativePaths.set(file, parsed.fileName);
    }
    if (unwrappedNever) {
      const { file, start, end, prefix, suffix } = unwrappedNever;
      unwrappedNever = undefined;
      const call = callAt(requireSourceFile(program, abs(file)), { start, end });
      if (!call || !returnsNever(checker, call)) {
        // Some expressions cannot start a statement; others lose contextual
        // inference. Restore the checked grouping before reporting trial
        // diagnostics. The next ordinary snapshot still checks everything.
        apply(file, [
          { start, end: start, text: prefix },
          { start: end, end, text: suffix },
        ]);
        continue;
      }
    }
    diagnostics([
      ...program.getGlobalDiagnostics(),
      ...program.getProgramDiagnostics(),
      ...program.getSyntacticDiagnostics(),
    ]);
    if (!erased) {
      let prepared = false;
      for (const [k, text] of definitions) {
        if (!modules.has(k) && program.getSourceFile(abs(shimPath(k)))) {
          try {
            modules.set(k, await prepare(k, text));
          } catch (e) {
            if (e instanceof MacroDefinitionError) {
              throw e;
            }
            throw new Error(`${k}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
          }
          prepared = true;
        }
      }
      if (prepared) {
        invalidateContexts();
        continue;
      }
    }
    const selectArrayPeer =
      (source: ast.SourceFile): SelectArrayPeer =>
      (snapshot, move, inserted) => {
        const peer = select(snapshot);
        return !native || retainsOrdinaryPeerInputs(project, peer, source, move, inserted)
          ? peer
          : undefined;
      };
    for (const { file, parsed } of live) {
      ledger.verify(
        file,
        parsed,
        checker,
        (text) => checkedOverlay(new Map([[parsed.fileName, text]])),
        selectArrayPeer(parsed),
      );
    }
    if (objectSurface) {
      const { file, start, end } = objectSurface;
      objectSurface = undefined;
      if (!inferredObjectSurface(requireSourceFile(program, abs(file)), { start, end }, checker)) {
        apply(file, [{ start, end, text: "" }]);
        continue;
      }
    }
    if (runtimeImports) {
      runtimeImports.verify(project, ledger);
      // C's temporary call witnesses may still mention a runtime reference
      // that a residual will drop. They are not published syntax or provenance.
      if (!pending.length) {
        const dropped = runtimeImports.prune(project, ledger);
        if (dropped.size) {
          for (const [file, edits] of dropped) {
            apply(file, edits);
          }
          continue;
        }
      }
    }
    // Only after the native authored view (including genuine unused imports)
    // has passed can we erase bindings consumed by earlier macro expansion.
    if (
      native &&
      authoredDeclarationsChecked &&
      !pending.length &&
      !erased &&
      compilerOptions.noUnusedLocals
    ) {
      let changed = false;
      for (const { file, parsed } of live) {
        if (!native.graph.applications.has(file)) {
          continue;
        }
        const edits = unusedMarkedImports(project, parsed);
        if (edits.length) {
          apply(file, edits);
          changed = true;
        }
      }
      if (changed) {
        continue;
      }
    }
    if (residualBatch) {
      residualBatch.verify(checker, requireSourceFile(program, abs(residualBatch.file)), (file) =>
        program.getSourceFile(abs(shimPath(file))),
      );
      residualBatch = undefined;
    }
    if (typeBatch) {
      const { file, start, original, uses } = typeBatch;
      const source = program.getSourceFile(abs(file));
      if (!source) {
        throw new Error("Missing application source for a type splice");
      }
      verifyTypeOccurrences(
        checker,
        source,
        original,
        uses,
        () => {
          const p = ledger.origin(file, start);
          return `${p.file}:${p.line}:${p.column}`;
        },
        anchor,
        ledger,
      );
      typeBatch = undefined;
    }
    function checkedOverlay(overlays: ReadonlyMap<string, string>) {
      // Proofs may also edit a previously unchanged dependency (e.g. to expose a
      // suppressed diagnostic). Normalize by the same physical/closed keys as this view.
      const rows = new Map(
        entries.map(([path, text]) => [relativeKey(path), [path, text] as [string, string]]),
      );
      for (const [path, text] of overlays) {
        const file = relativeKey(path);
        rows.set(file, [abs(file), text]);
      }
      return open([...rows.values()]);
    }
    // Every edited surviving context is checked before the next builder,
    // including after a child settles or the independent public seal erases.
    for (const { file, parsed } of live) {
      if (dirtyContexts.has(file)) {
        liveContexts.set(
          file,
          verifyQuoteContexts(
            parsed,
            liveContexts.get(file) ?? [],
            (text) => checkedOverlay(new Map([[parsed.fileName, text]])),
            { anchor, ledger, ambient },
            select,
          ),
        );
        dirtyContexts.delete(file);
      }
    }
    function attest(
      plans: readonly Scan[],
      only?: {
        readonly file: string;
        readonly ranges: readonly { readonly start: number; readonly end: number }[];
      },
    ) {
      const rootsByFile = new Map(plans.map((p) => [p.file, p.roots]));
      // An imported declaration can supply the only suppressed diagnostic,
      // even when its own file contains no marked import or generated text.
      const files = live.map(({ file, parsed }) => {
        const roots = rootsByFile.get(file) ?? [];
        return {
          source: parsed,
          contains: (position: number) =>
            only
              ? file === only.file &&
                only.ranges.some((r) => r.start <= position && position < r.end)
              : (revised.has(file) && ledger.depth(file, position) > 0) ||
                roots.some(({ node }) => node.getStart() <= position && position < node.end),
        };
      });
      const check = verifyBoundaries(files, checkedOverlay, diagnostics, select);
      if (!check) {
        return;
      }
      const applications = new Set(plans.flatMap((plan) => [...plan.calls.keys()]));
      const dependencies = checkDependencies(
        checker,
        files.map((f) => f.source),
        check,
        applications,
        at,
      );
      for (const plan of plans) {
        for (const { query } of plan.typeQueries) {
          dependencies.visit(query);
        }
        for (const { node, imp } of plan.calls.values()) {
          const parameters = modules.get(imp.module)?.parameters[imp.name];
          node.typeArguments?.forEach(dependencies.visit);
          const signature = checker.getResolvedSignature(node);
          for (const type of checker.getTypeArgumentsForResolvedSignature(signature)) {
            dependencies.nativeType(type, node);
          }
          for (const [i, arg] of node.arguments.entries()) {
            if (parameters?.[i]?.mode === "syntax") {
              dependencies.visit(arg);
              dependencies.nativeType(checker.getTypeAtLocation(arg), arg);
            }
          }
        }
      }
      return { check, dependencies };
    }
    const proof = pending.at(-1);
    const plans = live
      .filter(
        ({ file }) =>
          (native ? native.graph.applications.has(file) : !file.endsWith(".d.ts")) &&
          (!proof || proof.file === file),
      )
      .map(({ file, text, parsed }) =>
        inspect(file, text, parsed, checker, proof?.operand, native && project),
      );
    if (proof && !plans.some((p) => p.roots.length)) {
      const source = program.getSourceFile(abs(proof.file));
      // A temporary wrapper around a direct never-returning call changes
      // native control flow. Only the witness is an obligation here. The next
      // iteration checks the whole application after the erased seal is in place.
      const { start, end } = proof;
      diagnostics(
        program
          .getSemanticDiagnostics(abs(proof.file))
          .filter((d) => start <= d.pos && d.pos < end),
      );
      const evidence = attest([], { file: proof.file, ranges: [{ start, end }] });
      const checked = source && checkedResultOperand(source, proof.boundary, checker);
      if (!checked || !source) {
        const location = ledger.origin(proof.file, start);
        throw new Error(
          `${location.file}:${location.line}:${location.column}: Cannot verify the macro's declared result type here; use a nameable application type`,
        );
      }
      evidence?.dependencies.visit(checked.operand);
      const surface = checked.inferredObject ? " satisfies unknown" : "";
      let seal: CaptureEdit[] = [
        { start, end: proof.operand.start, text: proof.prefix },
        {
          start: proof.operand.end,
          end,
          text: `${proof.suffix}${surface})`,
          receiverOrigin: observations.selections.receiver(checked.operand),
        },
      ];
      let operand = checked.operand;
      while (ast.isParenthesizedExpression(operand)) {
        operand = operand.expression;
      }
      if (checked.widening !== undefined) {
        // A type assertion would freeze a native widening literal, silently
        // changing a later mutable copy's type. Keep an actual literal as
        // written. For other expressions, TypeScript obtains the fresh type
        // from the dead arm; only the independently checked operand executes.
        const literal =
          ast.isStringLiteral(operand) ||
          ast.isNumericLiteral(operand) ||
          ast.isBigIntLiteral(operand) ||
          ast.isNoSubstitutionTemplateLiteral(operand) ||
          operand.kind === ast.SyntaxKind.TrueKeyword ||
          operand.kind === ast.SyntaxKind.FalseKeyword;
        seal = [
          {
            start,
            end: proof.operand.start,
            text: literal ? "(" : `(false ? ${checked.widening} : (`,
          },
          { start: proof.operand.end, end, text: literal ? ")" : ") as never)" },
        ];
      } else if (
        proof.directNever &&
        ast.isCallExpression(operand) &&
        returnsNever(checker, operand)
      ) {
        // Even parentheses around the whole call disable native never flow.
        // Check the unwrapped call again in its actual statement position.
        seal = [
          { start, end: operand.getStart(), text: "" },
          { start: operand.end, end, text: "" },
        ];
        liveContexts.set(
          proof.file,
          (liveContexts.get(proof.file) ?? []).map((context) =>
            trimNeverContext(context, source, operand),
          ),
        );
        unwrappedNever = {
          file: proof.file,
          start,
          end: start + operand.end - operand.getStart(),
          prefix: proof.prefix,
          suffix: proof.suffix + ")",
        };
      }
      if (surface) {
        // The next normal project snapshot authenticates these driver-owned
        // UTF-16 bounds before any other edit or builder runs.
        const at =
          start +
          seal[0].text.length +
          (proof.operand.end - proof.operand.start) +
          proof.suffix.length;
        objectSurface = { file: proof.file, start: at, end: at + surface.length };
      }
      pending.pop();
      apply(proof.file, seal);
      continue;
    }
    if (plans.some((p) => p.annotations.length)) {
      for (const p of plans) {
        if (p.annotations.length) {
          apply(p.file, p.annotations);
        }
      }
      continue;
    }
    const p = plans.find((plan) => plan.roots.length);
    const active =
      proof && p
        ? {
            file: p.file,
            ranges: p.roots.map(({ node }) => ({ start: node.getStart(), end: node.end })),
          }
        : undefined;
    if (active) {
      diagnostics(
        program
          .getSemanticDiagnostics(abs(active.file))
          .filter((d) => active.ranges.some((r) => r.start <= d.pos && d.pos < r.end)),
      );
    } else {
      diagnostics(program.getSemanticDiagnostics());
    }
    if (native && !authoredDeclarationsChecked) {
      // A configured emit can have declaration diagnostics in otherwise valid
      // source. G08 annotations are already in this view, no builder has run.
      diagnostics(program.getDeclarationDiagnostics());
      authoredDeclarationsChecked = true;
    }
    const verifyAlias = attest(plans, active)?.check;
    if (p) {
      observations.selections.rememberProject(
        () => live.map(({ parsed }) => parsed),
        () => plans.flatMap((plan) => [...plan.calls.keys()]),
        checker,
        () => open(entries),
      );
    }
    // Baselines share one lazy proof-only emit snapshot. Only an originally
    // unanchored public type needs a second emission at the final boundary.
    const withPublication = (run: (read: ReadPublication) => void) => {
      let view: ReturnType<typeof open> | undefined;
      const publication = () => {
        view ??= open(entries, true);
        return select(view).program;
      };
      // Bind the native declaration bytes in this caller revision. Configured
      // output paths can have a different package mode or relative import base;
      // a proof of the authored binding belongs at its actual source path.
      const bind = (source: ast.SourceFile, output: string, text: string) => {
        const file = native ? source.fileName : output;
        const fileSystem = createFileSystemLayer([[file, text]]);
        let view: Snapshot;
        if (native) {
          view = snap.update({ ensurePrograms: true, fileSystem });
        } else {
          const id = snap.operation.createdPrograms?.[0]?.id;
          if (id === undefined) {
            throw new Error("No native closed proof program.");
          }
          view = snap.update({
            fileSystem,
            reconfigurePrograms: [
              {
                id,
                rootFiles: [...program.getRootFileNames(), file],
                compilerOptions,
                options: { moduleResolver: publicResolver },
              },
            ],
          });
        }
        try {
          return { project: select(view), file, [Symbol.dispose]: () => view.dispose() };
        } catch (error) {
          view.dispose();
          throw error;
        }
      };
      try {
        run((source, exported) =>
          publishedTypes(source, project, exported, publication, bind, api, ledger),
        );
      } finally {
        view?.[Symbol.dispose]();
      }
    };
    withPublication((read) => {
      for (const plan of plans) {
        observations.record(
          plan.file,
          plan.calls.keys(),
          checker,
          proof?.operand,
          read,
          program,
          (call, index) => {
            const imp = plan.calls.get(call)?.imp;
            return (
              !!imp && modules.get(imp.module)?.parameters[imp.name]?.[index]?.mode === "syntax"
            );
          },
        );
      }
    });
    if (p || plans.some((plan) => plan.typeQueries.length)) {
      const checkPublic = publicTypeBoundary(
        program,
        checker,
        publicResolver,
        snap,
        live.map((f) => f.parsed),
      );
      if (checkPublic) {
        for (const plan of plans) {
          const verify = (
            signature: ReturnType<Checker["getResolvedSignature"]>,
            site: ast.Node,
          ) => {
            try {
              checkPublic(signature, site);
            } catch (error) {
              throw at(site, error instanceof Error ? error.message : String(error));
            }
          };
          for (const { node } of plan.calls.values()) {
            verify(checker.getResolvedSignature(node), node);
          }
          for (const { query } of plan.typeQueries) {
            for (const signature of checker.getSignaturesOfType(
              checker.getTypeFromTypeNode(query),
              SignatureKind.Call,
            )) {
              verify(signature, query);
            }
          }
        }
      }
    }
    if (p) {
      let call = p.roots[0];
      try {
        const capturedFile = p.file;
        const ready = nextInvocation(
          call,
          p.calls,
          modules,
          checker,
          capturedFile,
          ledger,
          verifyAlias,
          liveContexts.get(capturedFile),
          (original, index) => {
            const actual = inlineCallableType(checker, original, index);
            if (!actual) {
              return;
            }
            const arg = original.arguments[index];
            const origin = ledger.origin(capturedFile, arg.getStart());
            const at = `${origin.file}:${origin.line}:${origin.column}`;
            const node =
              !actual.isErrorType() &&
              checker.typeToTypeNode(actual, arg, NodeBuilderFlags.NoTruncation);
            const recipe =
              node && portableTypeRecipe(node)
                ? captureInlineType(
                    original,
                    index,
                    api.printer.printNode(node).trim(),
                    (text) => checkedOverlay(new Map([[abs(capturedFile), text]])),
                    anchor,
                    ledger,
                    select,
                  )
                : undefined;
            return { at, recipe };
          },
        );
        call = ready.call;
        const { node, imp } = call;
        ledger.certifyArrays(
          p.file,
          node,
          ready.captures,
          checker,
          (text) => checkedOverlay(new Map([[node.getSourceFile().fileName, text]])),
          (n) => api.printer.printNode(n),
          selectArrayPeer(node.getSourceFile()),
        );
        const depth = ledger.depth(p.file, node.getStart()) + 1;
        if (depth > budget) {
          throw new Error(`Macro expansion exceeded ${budget} rounds (cycle or expansion budget)`);
        }
        rounds = Math.max(rounds, depth);
        const signature = checker.getResolvedSignature(node);
        const targs = checker.getTypeArgumentsForResolvedSignature(signature);
        const types: Record<string, ReflectedType> = Object.create(null);
        ready.module.typeParams[imp.name].forEach((name, i) => {
          const t = targs[i];
          if (!t) {
            throw new Error(`Unable to resolve macro type parameter ${name}`);
          }
          types[name] = reflect(checker, t, node, node.typeArguments?.[i]?.getText(), {
            slot: i,
            anchor,
            print: (n) => api.printer.printNode(n),
            capture: (n, query) => ledger.capture(p.file, n, checker, query),
            keys: (recipe) =>
              nativeOutputKeys(
                node,
                recipe,
                (text) => checkedOverlay(new Map([[abs(p.file), text]])),
                anchor,
                select,
              ),
          });
        });
        const visible = checker.getSymbolsInScope(
          node,
          SymbolFlags.Value | SymbolFlags.Type | SymbolFlags.Alias,
        );
        const locals = new Set(
          visible
            .filter((s) => s.declarations.some((d) => sources.has(relativeKey(d.path))))
            .map((s) => s.name),
        );
        const site = {
          file: p.file,
          offset: node.getStart(),
          reservedNames: new Set([...p.names, ...locals]),
          shadowedGlobals: locals,
          preservesGlobal: preservesGlobalAt(checker, node),
        };
        if (options.reportPhase) {
          const { file, line, column } = ledger.origin(p.file, node.getStart());
          await options.reportPhase({ file, line, column, macro: imp.name });
        }
        const rawResult: RenderedExpression = ready.module.invokeAnnotated
          ? await ready.module.invokeAnnotated(imp.name, ready.args, types, site)
          : { text: await ready.module.invoke(imp.name, ready.args, types, site), occurrences: [] };
        if (options.reportPhase) {
          await options.reportPhase(null);
        }
        if (typeof rawResult.text !== "string" || !rawResult.text.trim()) {
          throw new Error("Macro must return an expression");
        }
        const publicType = checker.getReturnTypeOfSignature(signature);
        const sourceType = callerResultType(checker, publicType, node, (candidate) =>
          p.calls.has(candidate),
        );
        const typeNode =
          !sourceType && checker.typeToTypeNode(publicType, node, NodeBuilderFlags.NoTruncation);
        const contract =
          sourceType?.text ?? (typeNode ? api.printer.printNode(typeNode) : undefined);
        if (!contract) {
          throw new Error("Cannot express the declared result type at this application");
        }
        const start = node.getStart();
        const decl = signature.declaration;
        if (!decl || checker.isUnknownSignature(signature)) {
          throw new Error("Cannot identify the macro's public signature");
        }
        const publicDeclaration = { path: decl.path, index: decl.index };
        // The original call remains in its contextual position. A second arm
        // is typed never, so it cannot widen that call or suggest a different
        // overload. Both arms are live to TS: a literal false would discard
        // incoming narrowing in the generated operand. Nothing here executes.
        const separator = needsStatementSeparator(node) ? ";" : "";
        const prefix = `${separator}((function(): boolean { return true; })() ? `;
        const original = { start: start + prefix.length, end: node.end + prefix.length };
        const left = `${prefix + node.getText()} : (`;
        const before = left + resultWitnessPrefix(contract);
        const after = `)) as (${contract}), (function(): never { throw 0; })()))`;
        // A residual's signature must already exist in the checking overlay.
        // Preparation checks declarations only; no residual builder runs here.
        if (rawResult.contexts?.length || rawResult.retainedContexts?.length) {
          for (const callee of rawResult.callees ?? []) {
            const target = callee.target.file;
            const text = definitions.get(target);
            if (!modules.has(target) && text !== undefined) {
              modules.set(target, await prepare(target, text));
            }
          }
        }
        const modes: ContextMode[] = (rawResult.contexts ?? []).map((c) => {
          if (c.meta.rootOnly || c.meta.I?.bindings.some((b) => b.runtime)) {
            return "bare";
          }
          return c.meta.C ? "construction" : "inferred";
        });
        const base = start + before.length;
        const sourceFile = p.file;
        const previousSource = p.source;
        const name = abs(sourceFile);
        function stageRuntime(expression: RenderedExpression, links?: ConfiguredImports): string {
          if (!expression.runtimeImports?.length) {
            return "";
          }
          if (!links) {
            throw new Error("Transporting a runtime dependency requires a configured project.");
          }
          return links.stage(
            project,
            sourceFile,
            expression.text,
            base,
            expression.runtimeImports,
            site.reservedNames,
          );
        }
        function proveCandidate(selected: readonly ContextMode[], only?: number) {
          const rendering = renderQuoteContexts(rawResult, selected);
          const linked = linkResiduals(
            sourceFile,
            rendering,
            base,
            (file) => definitions.has(file),
            site.reservedNames,
          );
          const replacement = before + rendering.text + after;
          const generated =
            previousSource.slice(0, start) +
            replacement +
            previousSource.slice(node.end) +
            (linked?.text ?? "") +
            stageRuntime(rendering, native && new ConfiguredImports());
          // Configured rows only contain edits. The first application in a
          // pristine file still needs this replacement; its canonical module
          // must remain the actual native mapper projection, never a closed shim.
          const trialRows = new Map(entries);
          trialRows.set(name, generated);
          if (!native) {
            for (const [module, prepared] of modules) {
              trialRows.set(abs(shimPath(module)), prepared.shim);
            }
          }
          const rows = [...trialRows];
          using trial = open(rows);
          const trialProject = select(trial);
          const trialFile = requireSourceFile(trialProject.program, name);
          const boundaries = rendering.boundaries
            .filter((_c, i) => only === undefined || i === only)
            .map((c) => offsetContext(c, base));
          const trialResult = {
            exact: sourceType?.exact,
            original,
            witness: { start: start + left.length, end: base + rendering.text.length + 2 },
            declaration: publicDeclaration,
          };
          const needsResult = only === undefined || boundaries.some((c) => c.meta.rootOnly);
          const returnedOperand = needsResult
            ? checkedResultOperand(trialFile, trialResult, trialProject.checker)?.operand
            : undefined;
          const openPeer = (text: string) =>
            open(
              rows.map(([path, value]) => [path, path === name ? text : value] as [string, string]),
            );
          const trialAnchor = (declaration: ast.Node, position = declaration.getStart()) => {
            if (declaration.getSourceFile().fileName !== trialFile.fileName || position < start) {
              return anchor(declaration, position);
            }
            if (
              position >= start + replacement.length &&
              position < start + replacement.length + previousSource.length - node.end
            ) {
              return anchor(declaration, position - replacement.length + node.end - start);
            }
            if (position >= original.start && position < original.end) {
              return anchor(declaration, position - prefix.length);
            }
          };
          const verified = verifyQuoteContexts(
            trialFile,
            boundaries,
            openPeer,
            {
              original,
              ledger,
              ambient,
              returnedOperand,
              invocation: {
                module: imp.module,
                name: imp.name,
                file: sourceFile,
                start,
                occurrences: rendering.occurrences.map((o) => ({
                  ...o,
                  start: o.start + base,
                  end: o.end + base,
                })),
              },
              anchor: trialAnchor,
            },
            select,
          );
          const retained =
            only === undefined
              ? verifyQuoteContexts(
                  trialFile,
                  (rendering.retainedContexts ?? []).map((c) => offsetContext(c, base)),
                  openPeer,
                  { ledger, anchor: trialAnchor, ambient },
                  select,
                )
              : [];
          if (
            only === undefined &&
            (rendering.boundaries.length || retained.length) &&
            !returnedOperand
          ) {
            const problems = trialProject.program
              .getSemanticDiagnostics(name)
              .filter(
                (diagnostic) =>
                  trialResult.witness.start <= diagnostic.pos &&
                  diagnostic.pos < trialResult.witness.end,
              );
            if (problems.length) {
              throw new Error(privateContextDiagnostics(problems, trialProject.program));
            }
            throw new Error(
              "The quote's inferred payload is not assignable to the declared macro result",
            );
          }
          return only === undefined
            ? {
                ...rendering,
                boundaries: verified.map((context) => offsetContext(context, -base)),
                retainedContexts: retained.map((context) => offsetContext(context, -base)),
              }
            : rendering;
        }
        // Choose at most three native forms for each actual occurrence. The
        // renderer supplies inner-to-outer occurrences; no Cartesian product
        // or retry of an authored builder is allowed.
        let chosen: ContextRendering | undefined;
        for (const [i, context] of (rawResult.contexts ?? []).entries()) {
          const choices: ContextMode[] = ["bare"];
          if (!context.meta.rootOnly && !context.meta.I?.bindings.some((b) => b.runtime)) {
            choices.push("inferred");
            if (context.meta.C) {
              choices.push("construction");
            }
          }
          let accepted = false;
          let reason: unknown;
          for (const mode of choices) {
            modes[i] = mode;
            try {
              if (modes.length === 1) {
                chosen = proveCandidate(modes);
              } else {
                proveCandidate(modes, i);
              }
              accepted = true;
              break;
            } catch (error) {
              reason = error;
            }
          }
          if (!accepted) {
            throw reason;
          }
        }
        const result =
          chosen ??
          (modes.length || rawResult.retainedContexts?.length
            ? proveCandidate(modes)
            : renderQuoteContexts(rawResult, modes));
        const operandEnd = base + result.text.length;
        const nextProof: PendingResult = {
          file: p.file,
          // The separator belongs to the statement list, outside the proof that
          // will be replaced by a seal (or erased for a direct never call).
          start: start + separator.length,
          end: operandEnd + after.length,
          boundary: {
            exact: sourceType?.exact,
            original,
            witness: { start: start + left.length, end: operandEnd + 2 },
            declaration: publicDeclaration,
          },
          directNever:
            publicType.flags === TypeFlags.Never && ast.isExpressionStatement(node.parent),
          operand: { start: start + before.length, end: operandEnd },
          prefix: needsValueBoundary(node) ? "((void 0, (" : "((",
          suffix: `${needsValueBoundary(node) ? "))" : ")"} as (${contract})`,
        };
        residualBatch = linkResiduals(
          p.file,
          result,
          start + before.length,
          (file) => definitions.has(file),
          site.reservedNames,
        );
        // Trials have private import ledgers. Only selected output can
        // contribute a live edge, origin or pruning obligation.
        const runtimeText = stageRuntime(result, runtimeImports);
        if (result.types?.length) {
          typeBatch = {
            file: p.file,
            start,
            original,
            uses: result.types.map((h) => ({
              ...h,
              start: start + before.length + h.start,
              end: start + before.length + h.end,
            })),
          };
        }
        apply(
          p.file,
          [
            {
              start,
              end: node.end,
              text: before + result.text + after,
              generation: depth,
              occurrences: result.occurrences.map((o) => ({
                ...o,
                start: o.start + before.length,
                end: o.end + before.length,
              })),
            },
          ],
          true,
        );
        if (result.boundaries.length || result.retainedContexts?.length) {
          const contexts = liveContexts.get(p.file) ?? [];
          contexts.push(
            ...[...result.boundaries, ...(result.retainedContexts ?? [])].map((context) =>
              offsetContext(context, base),
            ),
          );
          liveContexts.set(p.file, contexts);
          dirtyContexts.add(p.file);
        }
        pending.push(nextProof);
        const imports = (residualBatch?.text ?? "") + runtimeText;
        if (imports) {
          const end = p.source.length + (nextProof.end - node.end);
          apply(p.file, [{ start: end, end, text: imports }]);
        }
      } catch (e) {
        const original = ledger.origin(
          p.file,
          (e instanceof ConstantAdmissionError ? e.node : call.node).getStart(),
        );
        throw new Error(
          `${original.file}:${original.line}:${original.column}: ${call.imp.name}: ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        );
      }
      continue;
    }
    if (plans.some((p) => p.imports.length)) {
      const declarations = erasedCallableDeclarations(
        api,
        checker,
        plans.map((p) => ({
          source: requireSourceFile(program, abs(p.file)),
          uses: p.typeQueries,
          reserved: p.names,
        })),
        checkedOverlay,
        unsuppressedText,
        at,
        (use, declaration) => observations.preserveErasedCallable(use, declaration),
        select,
      );
      for (const p of plans) {
        if (p.imports.length) {
          const additions = declarations.get(nativePaths.get(p.file) ?? "");
          apply(
            p.file,
            p.imports.map((edit) => ({
              ...edit,
              text: edit.text + (additions?.get(edit.start) ?? ""),
            })),
          );
        }
      }
      erased = true;
      invalidateContexts();
      continue;
    }
    if (native && !erased && native.session.ordinaryRoots.length) {
      erased = true;
      invalidateContexts();
      continue;
    }
    withPublication((read) => {
      for (const { file, parsed } of live) {
        observations.verify(file, parsed, checker, read);
        observations.selections.verify(file, parsed, checker, program, checkedOverlay, select);
      }
    });
    const expanded: Record<string, string> = Object.create(null);
    const js: Record<string, string> = Object.create(null);
    if (native) {
      // An erased type argument can drop an original application from the final
      // native graph. Carry its last source for the planner's complete input
      // certificate, not as an extra root or a request to emit that file.
      for (const [file, text] of sources) {
        if (native.graph.applications.has(file)) {
          expanded[file] = text;
        }
      }
      native.finish?.(project, runtimeImports?.edges ?? [], () => ledger.provenance(expanded));
    } else {
      for (const p of plans) {
        expanded[p.file] = p.source;
        const emit = program.getJavaScriptEmit([abs(p.file)]);
        diagnostics(emit.diagnostics);
        for (const [path, file] of emit.outputFiles) {
          js[key(relativeKey(path))] = file.text;
        }
      }
    }
    return { expanded, js, rounds };
  }
}
