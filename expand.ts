import { resolve } from "node:path";
import {
  API, ModuleKind, ObjectFlags, SignatureKind, SymbolFlags, isObjectType,
  formatDiagnosticsWithColorAndContext, type Checker, type Diagnostic, type Type,
} from "typescript/sync";
import { createFileSystemWithLib } from "typescript/fs";
import * as ast from "typescript/ast";
import { makeValidatorArr, plusOne, type Shape } from "./validator.ts";

const main = resolve("main.ts");
const validator = resolve("validator.ts");
const shim = `
  export declare function makeValidatorArr<Typ extends object>(
    len: number
  ): (obj: unknown) => asserts obj is Typ[];
  export declare function plusOne(n: number): number;
`;

function describe(c: Checker, t: Type, syntax: string): Shape {
  if (!isObjectType(t) || (t.objectFlags & ObjectFlags.Class)
      || c.getIndexInfosOfType(t).length
      || c.getSignaturesOfType(t, SignatureKind.Call).length
      || c.getSignaturesOfType(t, SignatureKind.Construct).length)
    throw new Error("expected a concrete object with a finite set of data fields");

  const fields = c.getPropertiesOfType(t).map<Shape["fields"][number]>(p => {
    const key = p.name;
    const decl = p.declarations[0]?.resolve();
    if ((p.flags & SymbolFlags.Optional) || !decl || !ast.isPropertySignatureDeclaration(decl)
        || !decl.name || ast.isComputedPropertyName(decl.name))
      throw new Error("unsupported property " + key);
    // Query the instantiated object, so Box<number>.value gives number, not T.
    const field = c.getTypeOfPropertyOfType(t, key);
    if (field === c.getStringType()) return { key, kind: "string" };
    if (field === c.getNumberType()) return { key, kind: "number" };
    if (field === c.getBooleanType()) return { key, kind: "boolean" };
    throw new Error("unsupported field type for " + key);
  });
  if (!fields.length) throw new Error("expected at least one data field");
  return { syntax, fields };
}

type Edit = [start: number, end: number, replacement: string];
function apply(source: string, edits: Edit[]) {
  for (const [start, end, replacement] of edits.sort((a,b) => b[0] - a[0]))
    source = source.slice(0, start) + replacement + source.slice(end);
  return source;
}

function literal(arg: ast.Expression) {
  while (ast.isParenthesizedExpression(arg)) arg = arg.expression;
  if (ast.isNumericLiteral(arg)) {
    const n = Number(arg.text);
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  throw new Error("expected a nonnegative integer literal, got " + arg.getText());
}

export function expand(source: string): { source: string; js: string } {
  using api = new API();
  function check(ds: readonly Diagnostic[]) {
    if (ds.length) throw new Error(formatDiagnosticsWithColorAndContext(ds, api));
  }

  // Each round owns its ASTs, symbols and types. Only source text survives.
  let final = false;
  const seen = new Set<string>();
  for (let round = 0; round < 32; round++) {
    if (seen.has(source)) throw new Error("macro expansion cycle");
    seen.add(source);
    using snapshot = api.createSnapshot({
      fileSystem: createFileSystemWithLib(final ? [[main, source]] : [[main, source], [validator, shim]]),
      createPrograms: [{
        rootFiles: [main],
        compilerOptions: {
          strict: true, target: ast.ScriptTarget.ES2022, module: ModuleKind.ESNext,
          rewriteRelativeImportExtensions: true, types: [], skipLibCheck: true,
        },
      }],
    });
    const {program, checker: c} = snapshot.getProjects()[0];
    const file = program.getSourceFile(main)!;
    check([...program.getGlobalDiagnostics(), ...program.getProgramDiagnostics(),
           ...program.getSyntacticDiagnostics()]);

    const imports: Edit[] = [];
    const bindings = new Map<number, string>();
    for (const stmt of file.statements) {
      if (!ast.isImportDeclaration(stmt)) continue;
      const list = stmt.importClause?.namedBindings;
      if (!ast.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "./validator.ts"
          || !stmt.attributes?.attributes.some(a => a.name.text === "type"
            && ast.isStringLiteral(a.value) && a.value.text === "macro")
          || !list || !ast.isNamedImports(list) || stmt.importClause?.name || stmt.importClause?.phaseModifier)
        throw new Error("this demo only accepts named macro imports from ./validator.ts");
      for (const spec of list.elements) {
        if (spec.isTypeOnly) throw new Error("a macro must be imported as a value");
        const symbol = c.getSymbolAtLocation(spec.name)!;
        bindings.set(symbol.id, (spec.propertyName ?? spec.name).text);
      }
      imports.push([stmt.getStart(), stmt.end, "export {};"]);
    }

    const annotations: Edit[] = [];
    const leaves: [ast.CallExpression, string][] = [];
    function visit(node: ast.Node): void {
      if (ast.isImportDeclaration(node)) return;
      if (ast.isIdentifier(node)) {
        const parent = node.parent;
        const symbol = ast.isShorthandPropertyAssignment(parent)
          ? c.getShorthandAssignmentValueSymbol(parent) : c.getSymbolAtLocation(node);
        if (symbol && bindings.has(symbol.id)
            && !(ast.isCallExpression(parent) && parent.expression === node))
          throw new Error("macro imports must be called directly");
        return;
      }
      const count = leaves.length;
      node.forEachChild(visit);
      if (!ast.isCallExpression(node) || !ast.isIdentifier(node.expression)) return;
      const symbol = c.getSymbolAtLocation(node.expression);
      const name = symbol && bindings.get(symbol.id);
      if (!name) return;
      if (node.questionDotToken) throw new Error("optional macro calls are unsupported");
      if (name === "makeValidatorArr") {
        const decl = node.parent;
        const typ = node.typeArguments?.[0];
        if (!ast.isVariableDeclaration(decl) || decl.initializer !== node || !ast.isIdentifier(decl.name)
            || !typ || !ast.isTypeReferenceNode(typ))
          throw new Error("use const check = makeValidatorArr<NamedType>(length)");
        // TS2775 requires an explicit annotation even in the first semantic pass.
        if (!decl.type) annotations.push([decl.name.end, decl.name.end,
          `: (obj: unknown) => asserts obj is (${typ.getText()})[]`]);
      }
      if (leaves.length === count) leaves.push([node, name]);
    }
    if (bindings.size) visit(file);
    if (annotations.length) {
      source = apply(source, annotations);
      continue;
    }
    check(program.getSemanticDiagnostics());

    if (leaves.length) {
      const edits: Edit[] = leaves.map(([call, name]) => {
        const n = literal(call.arguments[0]);
        if (name === "plusOne") return [call.getStart(), call.end, plusOne(n).source];
        if (name !== "makeValidatorArr") throw new Error("unknown macro " + name);
        const sig = c.getResolvedSignature(call);
        const [t] = c.getTypeArgumentsForResolvedSignature(sig);
        if (!t) throw new Error("missing element type");
        const shape = describe(c, t, call.typeArguments![0].getText());
        const result = makeValidatorArr({ getTypeArg: () => shape }, n);
        return [call.getStart(), call.end, result.source];
      });
      source = apply(source, edits);
      continue;
    }
    if (imports.length) {
      source = apply(source, imports);
      final = true;
      continue;
    }
    const emit = program.getJavaScriptEmit([main]);
    check(emit.diagnostics);
    const js = [...emit.outputFiles.values()][0]?.text;
    if (js === undefined) throw new Error("missing JavaScript output");
    return { source, js };
  }
  throw new Error("macro expansion exceeded 32 rounds");
}
