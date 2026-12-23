import * as ts from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { API, type Checker, type Diagnostic, ModuleKind, type Program } from "typescript/sync";
import {
  ContractBindings,
  fail,
  MacroContractError,
  type ProjectEffect,
} from "./contract-bindings.ts";
import { CALLER_VIEW, editorSites, HOST_VIEW } from "./mapper-stage.ts";
import { firstProject, requireSourceFile } from "./native-project.ts";
import type { CheckedCallee, Projection } from "./projection.ts";

export { MacroContractError } from "./contract-bindings.ts";

export interface MacroParameter {
  readonly name: string;
  readonly mode: "syntax" | "data";
  /** Omittable in the native positional signature (not just accepting undefined). */
  readonly optional: boolean;
  readonly rest: boolean;
}
export interface MacroShim {
  readonly shim: string;
  readonly names: readonly { projectedStart: number; shimStart: number; length: number }[];
  readonly typeParams: Readonly<Record<string, readonly string[]>>;
  readonly parameters: Readonly<Record<string, readonly MacroParameter[]>>;
  /** Native mapper only; never part of executable lowering. */
  readonly editor?: { readonly callerCompanions: string; readonly sites: readonly CheckedCallee[] };
}

const exported = (s: ts.Node) =>
  s.getModifiers()?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
const modeNote = (p: MacroParameter) =>
  p.mode === "syntax" ? "syntax (unevaluated)" : "constant data";

/** Amend native @param tags, not a separate parallel description of the callable. */
function documentation(fn: ts.FunctionDeclaration, parameters: readonly MacroParameter[]): string {
  const docs = fn.jsDoc ?? [];
  const doc = docs.at(-1);
  const unused = new Map(parameters.map((p) => [p.name, p]));
  let last = doc?.getText() ?? "/** */";
  if (doc) {
    for (const tag of [...(doc.tags ?? [])].reverse()) {
      if (!ts.isJSDocParameterTag(tag) || !ts.isIdentifier(tag.name)) {
        continue;
      }
      const p = unused.get(tag.name.text);
      if (!p) {
        continue;
      }
      // TS tags include the next line's indentation and leading '*'.
      const tail = tag.getText().replace(/(?:[ \t]*(?:\r\n?|\n)[ \t]*\*?)*[ \t]*$/u, "");
      const i = tag.getStart() - doc.getStart() + tail.length;
      last = last.slice(0, i) + " [" + modeNote(p) + "]" + last.slice(i);
      unused.delete(p.name);
    }
  }
  if (unused.size) {
    last =
      last.slice(0, -2).trimEnd() +
      "\n" +
      [...unused.values()].map((p) => " * @param " + p.name + " - " + modeNote(p)).join("\n") +
      "\n */";
  }
  if (!doc && !unused.size) {
    return "";
  }
  return [...docs.slice(0, -1).map((d) => d.getText()), last].join("\n") + "\n";
}

function signature(fn: ts.FunctionDeclaration, bindings: ContractBindings, checker: Checker) {
  const id = fn.name;
  if (!id || fn.getModifiers()?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) {
    fail(id ?? fn, "A public macro must be a named function export, not a default export");
  }
  if (!fn.body) {
    fail(
      id,
      `Macro '${id.text}' must have a single implementation; overload signatures are unsupported`,
    );
  }
  const result = bindings.quoted(fn.type);
  if (!result) {
    fail(
      fn.type ?? id,
      `Macro '${id.text}' must return a direct Quote<T> imported from mprog.ts/meta`,
    );
  }
  const params: MacroParameter[] = [];
  const formals: string[] = [];
  const hostFormals: string[] = [];
  // Register all changed bindings first: TS type queries may refer forwards.
  const payloads = fn.parameters.map((p) => {
    const quoted = bindings.quoted(p.type);
    if (quoted || p.initializer) {
      bindings.changedFormal(p);
    }
    return quoted;
  });
  for (const generic of fn.typeParameters ?? []) {
    if (generic.constraint) {
      bindings.payload(generic.constraint);
    }
    if (generic.defaultType) {
      bindings.payload(generic.defaultType);
    }
  }
  for (const [i, p] of fn.parameters.entries()) {
    if (!ts.isIdentifier(p.name)) {
      fail(p.name, "Use a simple, individually typed identifier for each macro parameter");
    }
    if (p.name.text === "this") {
      fail(p.name, "A public macro cannot have a this receiver");
    }
    if (!p.type) {
      fail(p.name, `Macro parameter '${p.name.text}' needs an explicit type annotation`);
    }
    const quoted = payloads[i];
    if (quoted && (p.questionToken || p.initializer || p.dotDotDotToken)) {
      fail(
        p.type,
        `Syntax parameter '${p.name.text}' must be required: no optional, default or rest syntax operand`,
      );
    }
    const value = quoted ?? p.type;
    bindings.payload(value);
    const optional = checker.isOptionalParameter(p);
    const rest = !!p.dotDotDotToken;
    const parameter: MacroParameter = {
      name: p.name.text,
      mode: quoted ? "syntax" : "data",
      optional,
      rest,
    };
    params.push(parameter);
    let t = value.getText();
    // TS exposes a default BEFORE a required positional as T | undefined,
    // not x?: T, which would both change the arity and be invalid declaration TS.
    if (p.initializer && !optional) {
      t = "(" + t + ") | undefined";
    }
    // A directly attached comment takes priority over an enclosing @param in
    // native hover. Keep its text and put the mode on that surface, too.
    const doc = (p.jsDoc ?? [])
      .map((d) => d.getText().replace(/^\/\*\*/, "/** [" + modeNote(parameter) + "] ") + " ")
      .join("");
    const head = doc + (rest ? "..." : "") + p.name.getText() + (optional ? "?" : "") + ": ";
    formals.push(head + t);
    hostFormals.push(head + (quoted ? `import("mprog.ts/meta").Quote<${t}>` : t));
  }
  bindings.payload(result);
  const typeParams = fn.typeParameters?.map((p) => p.name.text) ?? [];
  const generics = fn.typeParameters?.map((p) => p.getText()).join(", ");
  const nameText = id.getText(); // Native symbols normalize escaped identifiers; mapped text must not.
  const prefix = documentation(fn, params) + "export declare function ";
  const companion = (name: string, parameters: readonly string[], resultType: string) => {
    const args = `(${parameters.join(", ")})=>${resultType}`;
    const generic = generics ? `<${generics}>` : "";
    // Type queries can also explicitly instantiate a generic function.
    // A type family with the same native generic header admits exactly the
    // instantiations of its single generic signature.
    const specialized = generics
      ? `/** @internal */ export type ${name}$at${generic}=${args};`
      : "";
    return `export declare namespace ${nameText}{/** @internal */ export type ${name}=${generic}${args};${specialized}}
`;
  };
  return {
    id,
    params,
    typeParams,
    prefix,
    // One source of truth for generics, defaults, rest and the two demand
    // modes. These are types, not an additional runtime or module export.
    hostView: companion(
      HOST_VIEW,
      hostFormals,
      `import("mprog.ts/meta").Quote<${result.getText()}>`,
    ),
    callerView: companion(CALLER_VIEW, formals, result.getText()),
    tail:
      nameText +
      (generics ? "<" + generics + ">" : "") +
      "(" +
      formals.join(", ") +
      "): " +
      result.getText() +
      ";",
  };
}

/** A supplemental is a private module, not a separate project. Use the
 * compiler's actual ambient edges; words in ordinary comments have no effect. */
function checkFileLocal(file: ts.SourceFile, checker: Checker): void {
  const effects: ProjectEffect[] = [];
  const augmented = new Set(file.moduleAugmentations.map((name) => name.parent));
  for (const s of file.statements) {
    if (
      !(
        ts.isNamespaceExportDeclaration(s) ||
        (ts.isModuleDeclaration(s) &&
          (augmented.has(s) ||
            ts.isStringLiteral(s.name) ||
            (!file.externalModuleIndicator &&
              checker.getSymbolAtLocation(s.name)?.escapedName === ts.InternalSymbolName.Global)))
      )
    ) {
      continue;
    }
    const name = s.name;
    const target = ts.isStringLiteral(name) ? "module " + name.getText() : "the global scope";
    effects.push({
      start: s.getStart(),
      end: s.end,
      projectedStart: name.getStart(),
      length: name.getWidth(),
      message: `A build-only .tmacro cannot augment ${target}. Move application-wide declarations into an application .d.ts file.`,
    });
  }
  const refs = [
    ["path", file.referencedFiles],
    ["types", file.typeReferenceDirectives],
    ["lib", file.libReferenceDirectives],
  ] as const;
  if (refs.some(([, targets]) => targets.length)) {
    const comments = ts.getLeadingCommentRanges(file.text, 0) ?? [];
    for (const [kind, targets] of refs) {
      for (const ref of targets) {
        // FileReference points at the attribute value, not the enclosing directive.
        // Erasing that value alone would leave a different, still-active reference.
        const comment = comments.find(
          (c) =>
            c.kind === ts.SyntaxKind.SingleLineCommentTrivia &&
            c.pos <= ref.pos &&
            ref.end <= c.end,
        );
        const empty = ref.pos === ref.end;
        effects.push({
          start: comment?.pos ?? 0,
          end: comment?.end ?? (file.statements[0] ?? file.endOfFileToken).getStart(),
          projectedStart: empty ? ref.pos - 1 : ref.pos,
          length: empty ? 2 : ref.end - ref.pos,
          message: `A build-only .tmacro cannot add a triple-slash ${kind} reference to the application. Use a module import or configure the dependency in the application project.`,
        });
      }
    }
  }
  if (!effects.length) {
    return;
  }
  effects.sort((a, b) => a.start - b.start || a.projectedStart - b.projectedStart);
  const [first] = effects;
  throw new MacroContractError(first.message, first.projectedStart, first.length, effects);
}

function surface(
  file: ts.SourceFile,
  checker: Checker,
  meta?: ts.SourceFile,
  program?: Program,
  syntax?: readonly Diagnostic[],
  projection?: Projection,
  implementationEnd = Infinity,
): MacroShim {
  checkFileLocal(file, checker);
  const bindings = new ContractBindings(file, checker, meta, program);
  const typeParams: Record<string, readonly string[]> = Object.create(null);
  const parameters: Record<string, readonly MacroParameter[]> = Object.create(null);
  const declarations: ReturnType<typeof signature>[] = [];
  for (const stmt of file.statements) {
    if (stmt.getStart() >= implementationEnd) {
      break;
    }
    if (ts.isExportDeclaration(stmt) || ts.isExportAssignment(stmt)) {
      if (
        ts.isExportDeclaration(stmt) &&
        !stmt.moduleSpecifier &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length === 0
      ) {
        continue; // export {};
      }
      fail(
        stmt,
        "A macro module must declare named exports directly; export lists and re-exports are unsupported",
      );
    }
    if (!exported(stmt)) {
      continue;
    }
    const end = ts.isFunctionDeclaration(stmt) && stmt.body ? stmt.body.getStart() : stmt.end;
    const malformed = syntax?.find((d) => d.pos >= stmt.getStart() && d.pos < end);
    if (malformed) {
      throw new MacroContractError(
        `Invalid macro signature: TS${malformed.code}: ${malformed.text}`,
        malformed.pos,
        Math.max(1, malformed.end - malformed.pos),
      );
    }
    if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) {
      bindings.payload(stmt);
      continue;
    }
    if (!ts.isFunctionDeclaration(stmt)) {
      fail(stmt, "A public macro must be a named function with an explicit signature");
    }
    const decl = signature(stmt, bindings, checker);
    if (Object.hasOwn(typeParams, decl.id.text)) {
      fail(decl.id, `Overloaded macro export '${decl.id.text}' is unsupported`);
    }
    typeParams[decl.id.text] = decl.typeParams;
    parameters[decl.id.text] = decl.params;
    declarations.push(decl);
  }
  if (!declarations.length) {
    fail(file.statements[0] ?? file, "Macro module has no named macro function exports");
  }
  const names: { projectedStart: number; shimStart: number; length: number }[] = [];
  let shim = bindings
    .declarations()
    .map((s) => s + "\n")
    .join("");
  for (const { id, prefix, tail } of declarations) {
    shim += prefix;
    names.push({ projectedStart: id.getStart(), shimStart: shim.length, length: id.getWidth() });
    shim += tail + "\n";
  }
  if (projection) {
    shim += declarations.map((d) => d.hostView).join("");
    return {
      shim,
      names,
      typeParams,
      parameters,
      editor: {
        callerCompanions: declarations.map((d) => d.callerView).join(""),
        sites: editorSites(
          file,
          checker,
          projection,
          declarations.map((d) => d.id),
        ),
      },
    };
  }
  return { shim, names, typeParams, parameters };
}

/** The content mapper never reads other files, loads imports, or evaluates the macro. */
export function makeShim(projectedDefinitions: string, projection?: Projection): MacroShim {
  const path = "/__mprog_canonical.ts";
  using api = new API();
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystem([[path, projectedDefinitions]]),
    createPrograms: [
      {
        rootFiles: [path],
        compilerOptions: { noResolve: true, noLib: true, types: [], module: ModuleKind.ESNext },
      },
    ],
  });
  const { program, checker } = firstProject(snapshot);
  return surface(
    requireSourceFile(program, path),
    checker,
    undefined,
    program,
    program.getSyntacticDiagnostics(path),
    projection,
  );
}

/** Check in the *definition* project: an import spelling alone is not proof of identity. */
export function checkMacroContract(
  file: ts.SourceFile,
  checker: Checker,
  metaFile: ts.SourceFile,
  program?: Program,
  implementationEnd?: number,
): MacroShim {
  return surface(file, checker, metaFile, program, undefined, undefined, implementationEnd);
}
