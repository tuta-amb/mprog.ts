/** Only an explicit invocation executes trusted macro code. Static analysis
 * and editor projection work exclusively with the source-level contract.
 */

import * as ast from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import type { RenderedExpression } from "./capture-types.ts";
import type { InvocationSite, ReflectedType } from "./compiler-types.ts";
import { analyzeMacroDefinition } from "./definition.ts";
import type { PreservesGlobal } from "./global-binding.ts";
import { firstProject } from "./native-project.ts";
import { createProjectFileSystem } from "./project-filesystem.ts";
import { lowerMacro } from "./projection.ts";
import { createRuntime } from "./runtime.ts";

export { checkMacroDefinition } from "./definition.ts";
export { MacroDefinitionError } from "./definition-diagnostic.ts";

const EXEC_PATH = "/__macro/executable.mts";
type Runtime = ReturnType<typeof createRuntime>;
type Builders = Readonly<Record<string, (...args: unknown[]) => unknown>>;

/** Adapt the closed ES module already verified by the checker to a function
 * with one lexical parameter. Emitting CommonJS here would inject bindings
 * such as exports and Object into valid author code. Keep the actual native
 * function names and remove only the native top-level export tokens.
 */
function initialize(
  filename: string,
  lowered: string,
  runtimeName: string,
  host: object,
): Builders {
  using api = new API();
  using executable = api.createSnapshot({
    fileSystem: createProjectFileSystem([[EXEC_PATH, lowered]]),
    createPrograms: [
      {
        rootFiles: [EXEC_PATH],
        compilerOptions: {
          strict: true,
          target: ast.ScriptTarget.ES2022,
          module: ModuleKind.ESNext,
          types: [],
        },
      },
    ],
  });
  const build = firstProject(executable).program;
  const syntax = build.getSyntacticDiagnostics();
  if (syntax.length) {
    throw new Error(`${filename}: invalid lowered module: ${syntax.map((d) => d.text).join("; ")}`);
  }
  const emit = build.getJavaScriptEmit([EXEC_PATH]);
  const js = [...emit.outputFiles.values()][0]?.text;
  if (emit.diagnostics.length || js === undefined) {
    throw new Error(
      `${filename}: could not emit macro module: ${emit.diagnostics.map((d) => d.text).join("; ")}`,
    );
  }
  using output = api.createSourceFile("/__macro/emitted.mjs", js);
  const table: string[] = [];
  let source = "";
  let end = 0;
  for (const stmt of output.sourceFile.statements) {
    let remove: ast.Node | undefined;
    if (ast.isFunctionDeclaration(stmt) && stmt.name) {
      remove = stmt.getModifiers()?.find((m) => m.kind === ast.SyntaxKind.ExportKeyword);
      if (remove) {
        table.push(`[${JSON.stringify(stmt.name.text)}]: ${stmt.name.getText()}`);
      }
    } else if (
      ast.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ast.isNamedExports(stmt.exportClause) &&
      !stmt.exportClause.elements.length
    ) {
      remove = stmt; // An explicit or native synthetic empty module marker.
    }
    if (remove) {
      source += js.slice(end, remove.getStart());
      end = remove.end;
    }
  }
  const factory = new Function(
    runtimeName,
    `"use strict";\n${source}${js.slice(end)}\nreturn {${table.join(",")}};`,
  ) as (host: object) => Builders;
  return factory(host);
}

/** One prepared module per build; one active lexical frame per invocation. */
export async function prepareMacroModule(filename: string, source: string) {
  const { contract, lowering, bindings } = analyzeMacroDefinition(filename, source);
  let active: Runtime | undefined;
  function frame(): Runtime {
    if (!active) {
      throw new Error("No active macro invocation");
    }
    return active;
  }
  const host = Object.freeze({
    quote: (...args: Parameters<Runtime["quote"]>) => frame().quote(...args),
    getTypeArg: (name: string) => frame().getTypeArg(name),
    meta: Object.freeze({
      freshIdentifier: (hint?: string) => frame().freshIdentifier(hint),
      getTypeArg(): never {
        throw new Error("Use a direct getTypeArg<T>() call for a reified macro parameter.");
      },
    }),
  });
  // A ready module's builder may fail repeatedly, but evaluating its module
  // body has one sticky outcome per build, including the original exception.
  let initialization:
    | { phase: "unstarted" | "initializing" }
    | { phase: "ready"; builders: Builders }
    | { phase: "failed"; reason: unknown } = { phase: "unstarted" };
  function builders() {
    switch (initialization.phase) {
      case "ready":
        return initialization.builders;
      case "failed":
        throw initialization.reason;
      case "initializing":
        throw new Error(`Re-entered macro module initialization: ${filename}`);
      default:
        break;
    }
    initialization = { phase: "initializing" };
    try {
      const ready = initialize(
        filename,
        [...bindings, lowerMacro(source, lowering)].join("\n"),
        lowering.runtimeName,
        host,
      );
      initialization = { phase: "ready", builders: ready };
      return ready;
    } catch (reason) {
      initialization = { phase: "failed", reason };
      throw reason;
    }
  }
  function invokeAnnotated(
    name: string,
    args: readonly unknown[],
    types: Readonly<Record<string, ReflectedType>>,
    site?: InvocationSite & { readonly preservesGlobal?: PreservesGlobal },
  ): RenderedExpression {
    if (!Object.hasOwn(contract.typeParams, name)) {
      throw new Error(`${filename}: no macro export named '${name}'`);
    }
    const previous = active;
    const runtime = createRuntime({
      typeArgs: types,
      reservedNames: site?.reservedNames,
      shadowedGlobals: site?.shadowedGlobals,
      preservesGlobal: site?.preservesGlobal,
    });
    active = runtime;
    try {
      const fn = builders()[name];
      return runtime.renderAnnotated(fn(...args));
    } catch (e) {
      throw new Error(
        `${filename}: macro '${name}' failed: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    } finally {
      runtime.close();
      active = previous;
    }
  }
  function invoke(...args: Parameters<typeof invokeAnnotated>): string {
    return invokeAnnotated(...args).text;
  }
  return { ...contract, invoke, invokeAnnotated };
}
