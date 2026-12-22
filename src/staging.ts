/** Staging operates on native TypeScript symbols; no textual binding heuristics. */
import * as ast from "typescript/ast";
import { type Checker, SymbolFlags, type Symbol as TsSymbol } from "typescript/sync";
import { meaningOfUse } from "./contract-bindings.ts";
import type { DefinitionDiagnostic, DefinitionLocation } from "./definition-diagnostic.ts";
import type { GlobalMeaning } from "./global-binding.ts";
import { type RelocatedWitness, witnessScopes } from "./witness-scope.ts";

export interface MappedSpan {
  sourceStart: number;
  generatedStart: number;
  length: number;
  stage: number;
}
type Range = { start: number; end: number };
type Role = "declare" | "ref" | "shorthand" | "bindShorthand" | "global";
type Annotation = Range & { id: string; name: string; role: Role; meaning?: GlobalMeaning };
export type Rewrite = Range & { text: string };

export class SourceMap {
  readonly byGenerated: readonly MappedSpan[];
  readonly bySource: readonly MappedSpan[];
  constructor(spans: readonly MappedSpan[]) {
    this.byGenerated = [...spans]
      .filter((s) => s.length > 0)
      .sort((a, b) => a.generatedStart - b.generatedStart);
    this.bySource = [...this.byGenerated].sort((a, b) => a.sourceStart - b.sourceStart);
  }
  private locate(
    spans: readonly MappedSpan[],
    field: "sourceStart" | "generatedStart",
    pos: number,
  ) {
    let l = 0;
    let r = spans.length;
    while (l < r) {
      const m = (l + r) >>> 1;
      if (spans[m][field] <= pos) {
        l = m + 1;
      } else {
        r = m;
      }
    }
    return l - 1;
  }
  fromGenerated(pos: number) {
    const a = this.byGenerated[this.locate(this.byGenerated, "generatedStart", pos)];
    return a && pos < a.generatedStart + a.length
      ? { start: a.sourceStart + pos - a.generatedStart, stage: a.stage }
      : undefined;
  }
  closestSource(pos: number): number {
    const exact = this.fromGenerated(pos);
    if (exact) {
      return exact.start;
    }
    const i = this.locate(this.byGenerated, "generatedStart", pos);
    const before = this.byGenerated[i];
    const after = this.byGenerated[i + 1];
    if (!before) {
      return after?.sourceStart ?? 0;
    }
    if (!after || pos - (before.generatedStart + before.length) < after.generatedStart - pos) {
      return before.sourceStart + before.length;
    }
    return after.sourceStart;
  }
  closestGenerated(pos: number): number {
    const i = this.locate(this.bySource, "sourceStart", pos);
    const before = this.bySource[i];
    const after = this.bySource[i + 1];
    if (!before) {
      return after?.generatedStart ?? 0;
    }
    if (pos < before.sourceStart + before.length) {
      return before.generatedStart + pos - before.sourceStart;
    }
    if (!after || pos - (before.sourceStart + before.length) < after.sourceStart - pos) {
      return before.generatedStart + before.length;
    }
    return after.generatedStart;
  }
}

function lexicalDeclaration(d: ast.Node) {
  return (
    ast.isVariableDeclaration(d) ||
    ast.isParameterDeclaration(d) ||
    ast.isBindingElement(d) ||
    ast.isFunctionDeclaration(d) ||
    ast.isFunctionExpression(d) ||
    ast.isClassLikeDeclaration(d) ||
    ast.isTypeAliasDeclaration(d) ||
    ast.isInterfaceDeclaration(d) ||
    ast.isTypeParameterDeclaration(d) ||
    ast.isEnumDeclaration(d) ||
    ast.isModuleDeclaration(d) ||
    ast.isImportSpecifier(d) ||
    ast.isImportClause(d) ||
    ast.isNamespaceImport(d)
  );
}
function nameOf(d: ast.Node): ast.Node | undefined {
  return (d as ast.Node & { name?: ast.Node }).name;
}
function bindingScope(decl: ast.Node): ast.Node {
  // Pattern elements inherit the scope of the whole declaration.
  let d = decl;
  while (ast.isBindingElement(d)) {
    d = d.parent.parent;
  }
  if (ast.isParameterDeclaration(d) || ast.isTypeParameterDeclaration(d)) {
    return d.parent;
  }
  if (ast.isFunctionExpression(d) || ast.isClassExpression(d)) {
    return d;
  }
  let p = d.parent;
  const functionScoped =
    ast.isVariableDeclaration(d) &&
    ast.isVariableDeclarationList(p) &&
    !(p.flags & ast.NodeFlags.BlockScoped);
  while (!ast.isSourceFile(p)) {
    if (
      ast.isFunctionLike(p) ||
      (!functionScoped &&
        (ast.isBlock(p) ||
          ast.isCaseBlock(p) ||
          ast.isForStatement(p) ||
          ast.isForOfStatement(p) ||
          ast.isForInStatement(p) ||
          ast.isCatchClause(p)))
    ) {
      return p;
    }
    p = p.parent;
  }
  return p;
}
// In a type query TS represents the 'this' keyword as an Identifier. It
// denotes the value receiver; its resolved class/parameter is not a new name.
function isQueriedThis(n: ast.Node): boolean {
  if (!ast.isIdentifier(n) || n.text !== "this") {
    return false;
  }
  let name: ast.EntityName = n;
  while (ast.isQualifiedName(name.parent) && name.parent.left === name) {
    name = name.parent;
  }
  return ast.isTypeQueryNode(name.parent) && name.parent.exprName === name;
}

function nonReference(n: ast.Identifier): boolean {
  const p = n.parent;
  if (n.text === "this" && ast.isParameterDeclaration(p) && p.name === n) {
    return true; // This pseudo-parameter is erased by TS, never freshened into a JS argument.
  }
  if (
    (ast.isPropertyAccessExpression(p) && p.name === n) ||
    (ast.isQualifiedName(p) && p.right === n) ||
    (ast.isMetaProperty(p) && p.name === n)
  ) {
    return true;
  }
  if (ast.isBindingElement(p) && p.propertyName === n) {
    return true;
  }
  if (
    (ast.isPropertyAssignment(p) ||
      ast.isPropertySignatureDeclaration(p) ||
      ast.isPropertyDeclaration(p) ||
      ast.isMethodDeclaration(p) ||
      ast.isMethodSignatureDeclaration(p) ||
      ast.isGetAccessorDeclaration(p) ||
      ast.isSetAccessorDeclaration(p) ||
      ast.isEnumMember(p)) &&
    p.name === n
  ) {
    return true;
  }
  return (
    (ast.isLabeledStatement(p) || ast.isBreakStatement(p) || ast.isContinueStatement(p)) &&
    p.label === n
  );
}

export function privateRuntimeName(file: ast.SourceFile): string {
  // Identifier.text is decoded by the native scanner (including Unicode escapes).
  // Check authored bindings too: a macro may quite legitimately name one __rt.
  const identifiers = new Set<string>();
  function visit(n: ast.Node): void {
    if (ast.isIdentifier(n)) {
      identifiers.add(n.text);
    }
    n.forEachChild(visit);
  }
  visit(file);
  let name = "__rt";
  while (identifiers.has(name)) {
    name += "_";
  }
  return name;
}

/** Resolve each authored token before releasing the native snapshot. Only
 * serializable binding metadata is carried forward to the runtime. */
export function analyzeStaging(
  filename: string,
  map: SourceMap,
  file: ast.SourceFile,
  c: Checker,
  metaFile: ast.SourceFile,
  runtimeName: string,
  relocated: readonly RelocatedWitness[],
) {
  const witness = witnessScopes(file, c, map, relocated);
  const edits: Rewrite[] = [];
  const annotations: Annotation[] = [];
  const diagnostics: DefinitionDiagnostic[] = [];
  const scopes = new Map<string, Range>();
  const canonicalModule = c.getSymbolOfSourceFile(metaFile.fileName);
  if (!canonicalModule) {
    throw new Error(`TypeScript did not resolve the metadata module: ${metaFile.fileName}`);
  }
  const canonicalId = canonicalModule.id;
  const metaExports = new Map(c.getExportsOfModule(canonicalModule).map((s) => [s.id, s.name]));

  function canonicalExport(symbol: TsSymbol | undefined) {
    if (!symbol) {
      return;
    }
    const target = symbol.flags & SymbolFlags.Alias ? c.getAliasedSymbol(symbol) : symbol;
    return metaExports.get(target.id);
  }
  function importedReflection(expression: ast.Expression): boolean {
    // A value whose *type* is typeof Meta can be an entirely different object.
    // Inspect the binding of the receiver, not just the selected member symbol.
    let callee = expression;
    while (ast.isParenthesizedExpression(callee)) {
      callee = callee.expression;
    }
    if (ast.isIdentifier(callee)) {
      const value = c.getSymbolAtLocation(callee);
      return !!(
        value &&
        value.flags & SymbolFlags.Alias &&
        canonicalExport(value) === "getTypeArg"
      );
    }
    if (!ast.isPropertyAccessExpression(callee) && !ast.isElementAccessExpression(callee)) {
      return false;
    }
    let member: string | undefined;
    if (ast.isPropertyAccessExpression(callee)) {
      member = callee.name.text;
    } else if (ast.isStringLiteral(callee.argumentExpression)) {
      member = callee.argumentExpression.text;
    }
    let base = callee.expression;
    while (ast.isParenthesizedExpression(base)) {
      base = base.expression;
    }
    if (member !== "getTypeArg" || !ast.isIdentifier(base)) {
      return false;
    }
    const receiver = c.getSymbolAtLocation(base);
    return !!(
      receiver &&
      receiver.flags & SymbolFlags.Alias &&
      c.getAliasedSymbol(receiver).id === canonicalId
    );
  }
  function sourceLocation(n: ast.Node, message: string): DefinitionLocation | undefined {
    const start = map.fromGenerated(n.getStart());
    if (!start) {
      return;
    }
    // A computed owner name can contain projected holes. Its generated width
    // includes helper text; locate both authored boundaries independently.
    const last = n.end > n.getStart() && map.fromGenerated(n.end - 1);
    const length = last && last.start >= start.start ? last.start - start.start + 1 : 0;
    return { file: filename, start: start.start, length, message };
  }
  function report(
    n: ast.Node,
    code: DefinitionDiagnostic["code"],
    message: string,
    cause?: ast.Node,
  ) {
    const location = sourceLocation(n, message);
    if (!location) {
      return;
    }
    const related = cause && sourceLocation(cause, "Declared here.");
    diagnostics.push({ ...location, code, related: related ? [related] : [] });
  }
  function receiverOwner(n: ast.Node, meaning: "value" | "type" = "value") {
    let current = n;
    while (current.parent && !ast.isSourceFile(current)) {
      const parent = current.parent;
      // A class and its members do not provide a receiver for the expressions
      // that decorate them. Nested ordinary functions have already been seen.
      if (ast.isDecorator(current)) {
        const cls = ast.isClassLikeDeclaration(parent) ? parent : parent.parent;
        if (ast.isClassLikeDeclaration(cls)) {
          current = cls;
          continue;
        }
      }
      // A member's key is evaluated while constructing the object/class, not
      // by calling its method or initializing a field on an instance. Only
      // bypass these owners on the *name* edge; defaults and bodies keep them.
      if (
        nameOf(parent) === current &&
        (ast.isFunctionLike(parent) || ast.isClassElement(parent))
      ) {
        current = ast.isClassLikeDeclaration(parent.parent) ? parent.parent : parent;
        continue;
      }
      // Likewise, 'extends expr' runs in the surrounding lexical context.
      if (
        ast.isClassLikeDeclaration(parent) &&
        ast.isHeritageClause(current) &&
        current.token === ast.SyntaxKind.ExtendsKeyword
      ) {
        current = parent;
        continue;
      }
      if (
        ast.isClassLikeDeclaration(parent) ||
        (meaning === "type" && ast.isInterfaceDeclaration(parent))
      ) {
        return parent;
      }
      if (
        ast.isFunctionLike(parent) &&
        !ast.isArrowFunction(parent) &&
        !ast.isFunctionOrConstructorTypeNode(parent) &&
        (meaning === "value" || ("body" in parent && parent.body))
      ) {
        // A polymorphic 'this' in a member names its containing type, not
        // the method or the runtime value passed in that method's this slot.
        if (meaning === "type" && ast.isClassLikeDeclaration(parent.parent)) {
          return parent.parent;
        }
        return parent;
      }
      current = parent;
    }
  }
  function lexicalSymbol(n: ast.Identifier) {
    const p = n.parent;
    return ast.isShorthandPropertyAssignment(p) && p.name === n
      ? c.getShorthandAssignmentValueSymbol(p)
      : c.getSymbolAtLocation(n);
  }
  function checkReceiver(n: ast.Node, mapped: { start: number; stage: number }, query: boolean) {
    // Projection arrows don't supply a receiver. Shorthand {arguments} has
    // the same value symbol as a bare read, distinct from its property key.
    if (ast.isIdentifier(n) && n.text === "arguments" && lexicalSymbol(n)?.declarations.length) {
      return;
    }
    // TS resolves new.target to its actual constructor/function, even when
    // anonymous. The 'target' token is *not* a lexical identifier to rename.
    const nativeOwner =
      ast.isMetaProperty(n) || query
        ? c.getSymbolAtLocation(n)?.declarations[0]?.resolve()
        : undefined;
    const owner = nativeOwner ?? receiverOwner(n);
    const atHole = witness.receiver(mapped.start, owner);
    const actual = atHole ? receiverOwner(atHole) : owner;
    if ((actual ? map.fromGenerated(actual.getStart())?.stage : 0) !== mapped.stage) {
      report(
        n,
        "MP_STAGE",
        `Stage error: '${n.getText()}' cannot capture a receiver across stages`,
        actual && (nameOf(actual) ?? actual.getFirstToken()),
      );
    } else if (query && atHole && actual && actual !== receiverOwner(n)) {
      report(
        n,
        "MP_STAGE",
        "The moved witness would change the value receiver of 'typeof this'. Name its type explicitly.",
        nameOf(actual) ?? actual.getFirstToken(),
      );
    }
  }
  function checkThisType(n: ast.ThisTypeNode, mapped: { start: number; stage: number }) {
    // On an authored this-type node TS supplies its exact class/interface.
    // A moved witness still has to be meaningful at its original hole; a new
    // receiver/type boundary cannot reinterpret that checked native identity.
    const symbol = c.getSymbolAtLocation(n);
    const declared = symbol?.declarations[0]?.resolve();
    const atHole = witness.receiver(mapped.start, declared);
    const owner = atHole ? receiverOwner(atHole, "type") : declared;
    const name = owner && (nameOf(owner) ?? owner.getFirstToken());
    const binding = name?.getSourceFile() === file && map.fromGenerated(name.getStart());
    if (binding && binding.stage !== mapped.stage) {
      report(
        n,
        "MP_STAGE",
        `Stage error: the polymorphic 'this' type cannot cross from stage ${binding.stage} to stage ${mapped.stage}. Name the application type or splice a type witness.`,
        name,
      );
    } else if (
      atHole &&
      binding &&
      symbol &&
      !symbol.declarations.some((d) => d.resolve() === owner)
    ) {
      // A nested quote can return to the same numbered stage with a different
      // class. A member checked against Builder is not evidence for App.
      report(
        n,
        "MP_STAGE",
        "The moved witness would change the owner of the polymorphic 'this' type. Name its type explicitly.",
        name,
      );
    }
  }
  function checkPrivateBrand(n: ast.PrivateIdentifier, mapped: { start: number; stage: number }) {
    const symbol = witness.privateBrand(n, mapped.start, c.getSymbolAtLocation(n));
    const declaration = symbol?.declarations[0]?.resolve();
    const name = declaration && nameOf(declaration);
    const binding = name && name.getSourceFile() === file && map.fromGenerated(name.getStart());
    if (binding && binding.stage !== mapped.stage) {
      report(
        n,
        "MP_STAGE",
        `Stage error: the private brand '${n.text}' belongs to a class at stage ${binding.stage}, not stage ${mapped.stage}.`,
        name,
      );
    }
  }
  function walk(n: ast.Node): void {
    const mapped = map.fromGenerated(n.getStart());
    // A synthetic checking callback isn't an application control-flow owner.
    // A whole generated function can return; a free statement fragment cannot
    // silently adopt the function into which it is eventually spliced.
    if (mapped && mapped.stage > 0 && ast.isReturnStatement(n)) {
      let owner = n.parent;
      while (!ast.isFunctionLike(owner) && !ast.isSourceFile(owner)) {
        owner = owner.parent;
      }
      if (map.fromGenerated(owner.getStart())?.stage !== mapped.stage) {
        report(
          n.getFirstToken() ?? n,
          "MP_STAGE",
          "A generated return needs its own enclosing quoted function; a free return cannot change owners.",
        );
      }
    }
    const query = !!mapped && isQueriedThis(n);
    if (
      mapped &&
      (query ||
        n.kind === ast.SyntaxKind.ThisKeyword ||
        n.kind === ast.SyntaxKind.SuperKeyword ||
        (ast.isMetaProperty(n) && n.keywordToken === ast.SyntaxKind.NewKeyword) ||
        (ast.isIdentifier(n) && n.text === "arguments" && !nonReference(n)))
    ) {
      checkReceiver(n, mapped, query);
    }
    if (mapped && ast.isThisTypeNode(n)) {
      checkThisType(n, mapped);
    }
    if (mapped && ast.isPrivateIdentifier(n)) {
      checkPrivateBrand(n, mapped);
    }
    if (ast.isIdentifier(n) && mapped && !query && !nonReference(n)) {
      const p = n.parent;
      const shorthand = ast.isShorthandPropertyAssignment(p) && p.name === n;
      const projected = lexicalSymbol(n);
      const symbol = witness.resolve(n, mapped.start, projected);
      const decl = symbol?.declarations[0]?.resolve();
      const name = decl && nameOf(decl);
      const local = decl?.getSourceFile().fileName === file.fileName;
      const bound = name && local && map.fromGenerated(name.getStart());
      if (symbol && decl && lexicalDeclaration(decl) && bound && mapped.stage !== bound.stage) {
        let hint: string;
        if (mapped.stage === 0) {
          hint = "Keep it in generated code, or pass a quote of it to a build-time helper.";
        } else if (ast.isTypeParameterDeclaration(decl)) {
          hint = `Capture getTypeArg<${n.text}>() at build time and splice its type witness.`;
        } else if (ast.isPartOfTypeNode(n)) {
          hint = "Use an application-stage type or splice an explicit type witness.";
        } else {
          hint = "Splice admissible build-time data or syntax instead of capturing the binding.";
        }
        report(
          n,
          "MP_STAGE",
          `Stage error: '${n.text}' is declared at stage ${bound.stage} but referenced at stage ${mapped.stage}. ${hint}`,
          name,
        );
      } else if (symbol && symbol.id !== projected?.id && bound) {
        report(
          n,
          "MP_STAGE",
          `The moved witness would change the binding of '${n.text}'. Bind it explicitly at the build stage.`,
          name,
        );
      }
      if (symbol && decl && name && lexicalDeclaration(decl) && mapped.stage > 0) {
        const originalEnd = mapped.start + (n.end - n.getStart());
        if (bound) {
          const declaration = name.getStart() === n.getStart();
          const id = "b" + bound.start;
          const bindShorthand =
            declaration &&
            ast.isBindingElement(p) &&
            !p.propertyName &&
            !p.dotDotDotToken &&
            ast.isObjectBindingPattern(p.parent);
          let role: Role;
          if (declaration) {
            role = bindShorthand ? "bindShorthand" : "declare";
          } else {
            role = shorthand ? "shorthand" : "ref";
          }
          annotations.push({ start: mapped.start, end: originalEnd, name: n.text, id, role });
          const scope = bindingScope(decl);
          scopes.set(id, { start: scope.getStart(), end: scope.end });
        }
      }
      // undefined and globalThis have native symbols but may have no declaration.
      // A similarly spelled local is never evidence of a definition-site global.
      if (symbol && !local && mapped.stage > 0) {
        const flags = meaningOfUse(n);
        if (c.resolveName(n.text, flags)?.id === symbol.id) {
          let meaning: GlobalMeaning = "value";
          if (flags === SymbolFlags.Type) {
            meaning = "type";
          } else if (flags === SymbolFlags.Namespace) {
            meaning = "namespace";
          }
          annotations.push({
            start: mapped.start,
            end: mapped.start + n.getWidth(),
            name: n.text,
            id: n.text,
            role: "global",
            meaning,
          });
        }
      }
    }
    if (mapped && mapped.stage === 0 && ast.isCallExpression(n)) {
      const callee = n.expression;
      if (importedReflection(callee)) {
        const t = n.typeArguments?.[0];
        const param =
          t &&
          ast.isTypeReferenceNode(t) &&
          ast.isIdentifier(t.typeName) &&
          !t.typeArguments?.length
            ? c.getSymbolAtLocation(t.typeName)?.declarations[0]?.resolve()
            : undefined;
        const def = param?.parent;
        if (
          n.arguments.length ||
          n.typeArguments?.length !== 1 ||
          !param ||
          !ast.isTypeParameterDeclaration(param) ||
          !def ||
          !ast.isFunctionDeclaration(def) ||
          !ast.isSourceFile(def.parent) ||
          !def.modifiers?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword)
        ) {
          report(
            t ?? callee,
            "MP_INTRINSIC",
            "getTypeArg<T>() needs a declared type parameter of the enclosing macro.",
          );
        } else {
          const end = map.fromGenerated(n.end - 1);
          if (end) {
            edits.push({
              start: mapped.start,
              end: end.start + 1,
              text: `${runtimeName}.getTypeArg(${JSON.stringify(param.name.text)})`,
            });
          } else {
            report(callee, "MP_INTRINSIC", "Could not locate the authored reflection call.");
          }
        }
      }
    }
    n.forEachChild(walk);
  }
  walk(file);
  return {
    edits,
    diagnostics,
    meta(_quoteStart: number, chunks: readonly Range[], holes: readonly Range[]) {
      return {
        chunks: chunks.map((chunk) =>
          annotations
            .filter((a) => a.start >= chunk.start && a.end <= chunk.end)
            .map((a) => ({ ...a, start: a.start - chunk.start, end: a.end - chunk.start })),
        ),
        visible: holes.map((hole) => {
          const pos = map.closestGenerated(hole.start);
          return [...scopes.entries()]
            .filter(([, scope]) => scope.start <= pos && pos <= scope.end)
            .map(([id]) => id);
        }),
      };
    },
  };
}
