/** Evaluate a natively checked and emitted, trusted build-time ES module. */
import * as ast from "typescript/ast";
import { API, ModuleKind } from "typescript/sync";
import { firstProject } from "./native-project.ts";
import { createProjectFileSystem } from "./project-filesystem.ts";

const EXEC_PATH = "/__macro/executable.mts";
type Builder = (...args: unknown[]) => unknown;
export type Builders = Readonly<
  Record<
    string,
    {
      readonly value: Builder;
      readonly make: (frame: object) => Builder;
    }
  >
>;

/** Adapt the closed ES module already verified by the checker to a function
 * with one lexical parameter. Emitting CommonJS here would inject bindings
 * such as exports and Object into valid author code. Keep the actual native
 * module lexical environment and lift only public builder function bodies.
 */
export function initialize(
  filename: string,
  lowered: string,
  runtimeName: string,
  host: { readonly install: (builders: Builders) => void },
): void {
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
    if (
      ast.isFunctionDeclaration(stmt) &&
      stmt.name &&
      stmt.getModifiers()?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword)
    ) {
      const name = stmt.name.getText();
      const key = JSON.stringify(stmt.name.text);
      // Keep the hoisted callable value (including its arity), but never enter
      // authored default initializers/body through an erased generic call.
      const formals: string[] = [];
      for (const p of stmt.parameters) {
        if (p.initializer || p.dotDotDotToken) {
          break;
        }
        formals.push(`_${formals.length}`);
      }
      source += js.slice(end, stmt.getStart());
      source += `function ${name}(${formals.join(",")}){return ${runtimeName}.bare(${key},arguments);}`;
      end = stmt.end;
      // Each invocation's *lexical* frame covers the original native params,
      // body and callbacks. The unnamed body keeps recursion on the guarded
      // module binding. No rewriting of ordinary functions or JS call graphs.
      table.push(
        `[${key}]:{value:${name},make:(${runtimeName})=>function${js.slice(stmt.name.end, stmt.end)}}`,
      );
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
    // Declarations are already hoisted when this native scope is entered.
    // The body factories close over that same scope, so an initial call
    // still observes the real TDZ, not a second or partly copied module.
    `"use strict";\n${runtimeName}.install({${table.join(",")}});\n${source}${js.slice(end)}`,
  ) as (host: object) => void;
  factory(host);
}
