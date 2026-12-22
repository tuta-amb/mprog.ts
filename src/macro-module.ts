/** The only phase that executes macro code is PreparedMacroModule.invoke().
 * Checking, shim generation and editor projection never evaluate a macro.
 * Macro bodies are trusted build-time JavaScript, not sandboxed code.
 */

import { ScriptTarget } from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import type { InvocationSite, ReflectedType } from "./compiler-types.ts";
import { analyzeMacroDefinition } from "./definition.ts";
import { firstProject } from "./native-project.ts";
import { createProjectFileSystem } from "./project-filesystem.ts";
import { lowerMacro } from "./projection.ts";
import { createRuntime } from "./runtime.ts";

export { checkMacroDefinition } from "./definition.ts";
export { MacroDefinitionError } from "./definition-diagnostic.ts";

const EXEC_PATH = "/__macro/executable.cts";
const options = { strict: true, target: ScriptTarget.ES2022, types: [] };

/** Prepare a standalone trusted module. Its initializer runs only on invocation. */
export async function prepareMacroModule(filename: string, source: string) {
  const { contract, lowering, bindings } = analyzeMacroDefinition(filename, source);
  const { typeParams } = contract;
  const lowered = [...bindings, lowerMacro(source, lowering)].join("\n");
  using api = new API();
  using executable = api.createSnapshot({
    fileSystem: createProjectFileSystem([[EXEC_PATH, lowered]]),
    createPrograms: [
      { rootFiles: [EXEC_PATH], compilerOptions: { ...options, module: ModuleKind.CommonJS } },
    ],
  });
  const build = firstProject(executable).program;
  const syntax = build.getSyntacticDiagnostics();
  if (syntax.length) {
    throw new Error(`${filename}: invalid lowered module: ${syntax.map((d) => d.text).join("; ")}`);
  }
  const emit = build.getJavaScriptEmit([EXEC_PATH]);
  if (emit.diagnostics.length) {
    throw new Error(
      `${filename}: could not emit macro module: ${emit.diagnostics.map((d) => d.text).join("; ")}`,
    );
  }
  const js = [...emit.outputFiles.values()][0]?.text;
  if (js === undefined) {
    throw new Error(`${filename}: TypeScript did not emit the macro module`);
  }
  // Lexically inject an invocation-local runtime. This compiles the function
  // but does not run any top-level module statements until invocation.
  type Runtime = ReturnType<typeof createRuntime>;
  type RuntimeWithMeta = Runtime & {
    meta: { freshIdentifier: Runtime["freshIdentifier"]; getTypeArg(): never };
  };
  const execute = new Function("exports", lowering.runtimeName, js) as (
    exports: Record<string, unknown>,
    runtime: RuntimeWithMeta,
  ) => void;
  function invoke(
    name: string,
    args: readonly unknown[],
    types: Readonly<Record<string, ReflectedType>>,
    site?: InvocationSite,
  ): string {
    if (!Object.hasOwn(typeParams, name)) {
      throw new Error(`${filename}: no macro export named '${name}'`);
    }
    const runtime = createRuntime({
      typeArgs: types,
      reservedNames: site?.reservedNames,
      shadowedGlobals: site?.shadowedGlobals,
    });
    const exports: Record<string, unknown> = Object.create(null);
    try {
      // Only the public intrinsic values are reachable through an authored
      // namespace binding; the internal runtime stays private. Direct type
      // reflection calls have already been lowered by native symbol identity.
      const meta = Object.freeze({
        freshIdentifier: runtime.freshIdentifier,
        getTypeArg(): never {
          throw new Error("Use a direct getTypeArg<T>() call for a reified macro parameter.");
        },
      });
      execute(exports, Object.assign(runtime, { meta }));
      const fn = exports[name];
      if (typeof fn !== "function") {
        throw new Error("export is not a function");
      }
      return runtime.render(fn(...args));
    } catch (e) {
      throw new Error(
        `${filename}: macro '${name}' failed: ${e instanceof Error ? e.message : String(e)}`,
        { cause: e },
      );
    }
  }
  return { ...contract, invoke };
}
