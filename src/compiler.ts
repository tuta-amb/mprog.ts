import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import * as ast from "typescript/ast";
import {
  API,
  type Checker,
  type Diagnostic,
  formatDiagnostics,
  ModuleKind,
  ModuleResolutionKind,
  SignatureKind,
  SymbolFlags,
  TypeFormatFlags,
  TypePredicateKind,
} from "typescript/sync";
import { constantValue } from "./compiler-constants.ts";
import { reflect } from "./compiler-reflect.ts";
import type {
  CompileResult,
  CompilerOptions,
  PreparedMacroModule,
  ReflectedType,
} from "./compiler-types.ts";
import { firstProject } from "./native-project.ts";
import { createProjectFileSystem } from "./project-filesystem.ts";

export type * from "./compiler-types.ts";

const virtualRoot = resolve(process.cwd(), ".staged-project");
const abs = (key: string) => resolve(virtualRoot, key);
const relativeKey = (file: string) => relative(virtualRoot, file).split(sep).join("/");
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
    throw new Error("Expected a project-relative file path: " + input);
  }
  return p;
}
const shimPath = (s: string) => s.replace(/\.tmacro$/, ".d.tmacro.ts");
function at(node: ast.Node, message: string): Error {
  const sf = node.getSourceFile();
  const lc = sf.getLineAndCharacterOfPosition(node.getStart());
  return new Error(`${relativeKey(sf.fileName)}:${lc.line + 1}:${lc.character + 1}: ${message}`);
}
interface MacroImport {
  local: number;
  name: string;
  module: string;
}
interface Leaf {
  node: ast.CallExpression;
  imp: MacroImport;
}
type Edit = [start: number, end: number, text: string];
interface Scan {
  file: string;
  source: string;
  leaves: Leaf[];
  annotations: Edit[];
  imports: Edit[];
  names: Set<string>;
}
function edited(text: string, edits: readonly Edit[]) {
  let cursor = text.length;
  const pieces: string[] = [];
  for (const [start, end, replacement] of [...edits].sort((a, b) => b[0] - a[0])) {
    if (end > cursor || start > end) {
      throw new Error("Overlapping compiler edits");
    }
    pieces.push(text.slice(end, cursor), replacement);
    cursor = start;
  }
  pieces.push(text.slice(0, cursor));
  return pieces.reverse().join("");
}
function inspect(file: string, source: string, sf: ast.SourceFile, c: Checker): Scan {
  const names = new Set<string>();
  const bindings = new Map<number, MacroImport>();
  const spellings = new Set<string>();
  const plan: Scan = { file, source, leaves: [], annotations: [], imports: [], names };
  for (const stmt of sf.statements) {
    if (!ast.isImportDeclaration(stmt) || !ast.isStringLiteral(stmt.moduleSpecifier)) {
      continue;
    }
    const spec = stmt.moduleSpecifier.text;
    const macro = stmt.attributes?.attributes.some(
      (a) => a.name.text === "type" && ast.isStringLiteral(a.value) && a.value.text === "macro",
    );
    if (!macro) {
      if (spec.endsWith(".tmacro")) {
        throw at(stmt, 'Import a .tmacro module with { type: "macro" }');
      }
      continue;
    }
    if (!/^\.\.?\//.test(spec) || !spec.endsWith(".tmacro")) {
      throw at(stmt, "Use a relative .tmacro file for macro imports");
    }
    const module = key(posix.join(posix.dirname(file), spec));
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
      const imp = { local: sym.id, name: (elem.propertyName ?? elem.name).text, module };
      bindings.set(sym.id, imp);
      spellings.add(elem.name.text);
    }
    plan.imports.push([stmt.getStart(), stmt.end, "export {};"]);
  }
  function visit(n: ast.Node): void {
    if (ast.isImportDeclaration(n)) {
      return;
    }
    if (
      ast.isExportDeclaration(n) &&
      n.moduleSpecifier &&
      ast.isStringLiteral(n.moduleSpecifier) &&
      n.moduleSpecifier.text.endsWith(".tmacro")
    ) {
      throw at(n, "Cannot re-export a compile-time module at runtime");
    }
    if (
      ast.isCallExpression(n) &&
      n.expression.kind === ast.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ast.isStringLiteral(n.arguments[0]) &&
      n.arguments[0].text.endsWith(".tmacro")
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
        sym &&
        bindings.has(sym.id) &&
        !(ast.isCallExpression(parent) && parent.expression === n)
      ) {
        throw at(n, "A macro binding must be called directly");
      }
      return;
    }
    const prior = plan.leaves.length;
    n.forEachChild(visit);
    if (
      !ast.isCallExpression(n) ||
      !ast.isIdentifier(n.expression) ||
      !spellings.has(n.expression.text)
    ) {
      return;
    }
    const sym = c.getSymbolAtLocation(n.expression);
    const imp = sym && bindings.get(sym.id);
    if (!imp) {
      return;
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
        plan.annotations.push([
          d.name.end,
          d.name.end,
          ": " + c.typeToString(returnType, n, TypeFormatFlags.NoTruncation),
        ]);
      }
    }
    if (plan.leaves.length === prior) {
      plan.leaves.push({ node: n, imp });
    }
  }
  visit(sf);
  return plan;
}

/**
 * Expand trusted macro modules in a closed project, using TypeScript's semantic
 * checker for both input and output. No JS from ordinary application files runs.
 * Files/outputs are project-relative. Only files reachable from entry are emitted.
 */
export async function compileProject(options: CompilerOptions): Promise<CompileResult> {
  const entry = key(options.entry);
  const budget = options.maxRounds ?? 32;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 1024) {
    throw new Error("maxRounds must be an integer between 1 and 1024");
  }
  const sources = new Map<string, string>();
  const definitions = new Map<string, string>();
  for (const [raw, text] of Object.entries(options.files)) {
    const path = key(raw);
    const map = path.endsWith(".tmacro") ? definitions : sources;
    if (map.has(path)) {
      throw new Error("Duplicate project path: " + path);
    }
    map.set(path, text);
  }
  if (!sources.has(entry)) {
    throw new Error("Missing TypeScript entry: " + entry);
  }
  for (const f of definitions.keys()) {
    if (sources.has(shimPath(f))) {
      throw new Error("Macro declaration shim collides with project input: " + shimPath(f));
    }
  }
  const modules = new Map<string, PreparedMacroModule>();
  const prepare =
    options.prepareModule ??
    (async (file: string, text: string) =>
      (await import("./macro-module.ts")).prepareMacroModule(file, text));
  using api = new API();
  const diagnostics = (ds: readonly Diagnostic[]) => {
    if (ds.length) {
      throw new Error(
        formatDiagnostics(ds, api)
          .replaceAll(virtualRoot + sep, "")
          .trim(),
      );
    }
  };
  const seen = new Set<string>();
  let rounds = 0;
  let erased = false;
  while (true) {
    const entries: [string, string][] = [...sources].map(([k, v]) => [abs(k), v]);
    if (!erased) {
      for (const k of definitions.keys()) {
        entries.push([abs(shimPath(k)), modules.get(k)?.shim ?? "export {};"]);
      }
    }
    using snap = api.createSnapshot({
      fileSystem: createProjectFileSystem(entries),
      createPrograms: [
        {
          rootFiles: [abs(entry)],
          compilerOptions: {
            strict: true,
            target: ast.ScriptTarget.ES2022,
            module: ModuleKind.ESNext,
            moduleResolution: ModuleResolutionKind.Bundler,
            rewriteRelativeImportExtensions: true,
            allowArbitraryExtensions: true,
            types: [],
            skipLibCheck: false,
          },
        },
      ],
    });
    const { program, checker } = firstProject(snap);
    const live = [...sources].flatMap(([file, text]) => {
      const parsed = program.getSourceFile(abs(file));
      return parsed ? [{ file, text, parsed }] : [];
    });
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
            throw new Error(k + ": " + (e instanceof Error ? e.message : String(e)), { cause: e });
          }
          prepared = true;
        }
      }
      if (prepared) {
        continue;
      }
    }
    const plans = live
      .filter(({ file }) => !file.endsWith(".d.ts"))
      .map(({ file, text, parsed }) => inspect(file, text, parsed, checker));
    if (plans.some((p) => p.annotations.length)) {
      for (const p of plans) {
        if (p.annotations.length) {
          sources.set(p.file, edited(p.source, p.annotations));
        }
      }
      continue;
    }
    diagnostics(program.getSemanticDiagnostics());
    if (plans.some((p) => p.leaves.length)) {
      if (rounds++ >= budget) {
        throw new Error(`Macro expansion exceeded ${budget} rounds (cycle or expansion budget)`);
      }
      const state = JSON.stringify(live.map(({ text }) => text));
      if (seen.has(state)) {
        throw new Error("Macro expansion cycle");
      }
      seen.add(state);
      for (const p of plans) {
        const edits: Edit[] = [];
        for (const { node, imp } of p.leaves) {
          try {
            const mod = modules.get(imp.module);
            if (!mod || !Object.hasOwn(mod.typeParams, imp.name)) {
              throw new Error("Unknown macro " + imp.name + " in " + imp.module);
            }
            const args = node.arguments.map((a) => constantValue(checker, a));
            const signature = checker.getResolvedSignature(node);
            const targs = checker.getTypeArgumentsForResolvedSignature(signature);
            const types: Record<string, ReflectedType> = Object.create(null);
            mod.typeParams[imp.name].forEach((name, i) => {
              const t = targs[i];
              if (!t) {
                throw new Error("Unable to resolve macro type parameter " + name);
              }
              types[name] = reflect(checker, t, node, node.typeArguments?.[i]?.getText());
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
            const text = await mod.invoke(imp.name, args, types, {
              file: p.file,
              offset: node.getStart(),
              reservedNames: new Set([...p.names, ...locals]),
              shadowedGlobals: locals,
            });
            if (typeof text !== "string" || !text.trim()) {
              throw new Error("Macro must return an expression");
            }
            if (text.trim() === node.getText().trim()) {
              throw new Error("Macro expansion cycle: " + imp.name);
            }
            const contract = checker.typeToString(
              checker.getReturnTypeOfSignature(signature),
              node,
              TypeFormatFlags.NoTruncation,
            );
            edits.push([node.getStart(), node.end, `((${text}) satisfies (${contract}))`]);
          } catch (e) {
            throw at(node, `${imp.name}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        if (edits.length) {
          sources.set(p.file, edited(p.source, edits));
        }
      }
      continue;
    }
    if (plans.some((p) => p.imports.length)) {
      for (const p of plans) {
        if (p.imports.length) {
          sources.set(p.file, edited(p.source, p.imports));
        }
      }
      erased = true;
      continue;
    }
    const expanded: Record<string, string> = Object.create(null);
    const js: Record<string, string> = Object.create(null);
    for (const p of plans) {
      expanded[p.file] = p.source;
      const emit = program.getJavaScriptEmit([abs(p.file)]);
      diagnostics(emit.diagnostics);
      for (const [path, file] of emit.outputFiles) {
        js[key(relativeKey(path))] = file.text;
      }
    }
    return { expanded, js, rounds };
  }
}
