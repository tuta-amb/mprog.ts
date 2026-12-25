/** A private typeof witness may refer to a named runtime value already carried
 * by a direct quoted data property. It never requests an import of its own. */
import * as ast from "typescript/ast";
import { type Checker, type Project, SymbolFlags } from "typescript/sync";
import { unwrap } from "./captured-callable.ts";
import { type RuntimeReference, runtimeReference } from "./configured-runtime.ts";
import type { ConfiguredHostEvidence } from "./host-project.ts";

export interface ContextRuntimeValue {
  readonly property: string;
  readonly ref: RuntimeReference;
}

type FieldPhase = "source" | "rendered";

function loweredProto(name: ast.PropertyName, phase: FieldPhase) {
  return (
    phase === "rendered" &&
    ast.isComputedPropertyName(name) &&
    ast.isStringLiteral(name.expression) &&
    name.expression.text === "__proto__"
  );
}

function field(property: ast.ObjectLiteralElementLike, phase: FieldPhase = "source") {
  if (
    ast.isShorthandPropertyAssignment(property) &&
    ast.isIdentifier(property.name) &&
    !property.objectAssignmentInitializer
  ) {
    return { name: property.name.text, value: property.name };
  }
  if (ast.isPropertyAssignment(property)) {
    // A source colon-form __proto__ is a prototype setter, not an own
    // data field. Only the renderer lowers a shorthand into the computed
    // literal to preserve its own-key semantics after the value is renamed.
    const name = ast.isIdentifier(property.name) ? property.name.text : undefined;
    if (name === "__proto__" || (!name && !loweredProto(property.name, phase))) {
      return;
    }
    const value = unwrap(property.initializer);
    if (ast.isIdentifier(value)) {
      return { name: name ?? "__proto__", value };
    }
  }
}

export function runtimeField(raw: ast.Expression, name: string, phase: FieldPhase = "source") {
  const object = unwrap(raw);
  if (!ast.isObjectLiteralExpression(object)) {
    return;
  }
  // Never guess which definition wins a spread or a computed key. The
  // private query names a particular own data field, not an object shape.
  if (
    object.properties.some(
      (p) =>
        ast.isSpreadAssignment(p) ||
        !p.name ||
        (ast.isComputedPropertyName(p.name) && !loweredProto(p.name, phase)),
    )
  ) {
    return;
  }
  const keys = object.properties.filter(
    (p) =>
      !ast.isSpreadAssignment(p) &&
      p.name &&
      (((ast.isIdentifier(p.name) || ast.isStringLiteral(p.name)) && p.name.text === name) ||
        (name === "__proto__" && loweredProto(p.name, phase))),
  );
  return keys.length === 1 ? field(keys[0], phase)?.value : undefined;
}

function binding(checker: Checker, id: ast.Identifier) {
  return ast.isShorthandPropertyAssignment(id.parent) && id.parent.name === id
    ? checker.getShorthandAssignmentValueSymbol(id.parent)
    : checker.getSymbolAtLocation(id);
}

export function runtimeValues(
  raw: ast.Expression | undefined,
  checker: Checker,
  importValue: ConfiguredHostEvidence["runtimeImport"] | undefined,
  at: string,
): ContextRuntimeValue[] {
  const object = raw && unwrap(raw);
  if (!importValue || !object || !ast.isObjectLiteralExpression(object)) {
    return [];
  }
  return object.properties.flatMap((p) => {
    const value = field(p);
    if (!value) {
      return [];
    }
    const symbol = binding(checker, value.value);
    if (!symbol || !(symbol.flags & SymbolFlags.Alias)) {
      return [];
    }
    const target = checker.getAliasedSymbol(symbol);
    if (
      !target.declarations.length ||
      !target.declarations.every((d) => d.kind === ast.SyntaxKind.FunctionDeclaration)
    ) {
      return [];
    }
    const runtime = importValue(value.value, symbol, at);
    return runtime && "ref" in runtime ? [{ property: value.name, ref: runtime.ref }] : [];
  });
}

/** The same authenticated macro-side reference, ignoring only its source
 * location (the type peer and its actual value occurrence are distinct). */
export function sameRuntimeValue(a: RuntimeReference, b: RuntimeReference) {
  return (
    a.origin === b.origin &&
    a.specifier === b.specifier &&
    a.exportName === b.exportName &&
    a.target === b.target &&
    a.local === b.local &&
    a.conditional === b.conditional &&
    JSON.stringify(a.declarations) === JSON.stringify(b.declarations)
  );
}

/** Bind only a direct property query to the same import symbol as the actual
 * object operand in this author checker. A private variable of the same
 * spelling, a namespace access, or another property is not authority. */
export function authorRuntimeQuery(
  checker: Checker,
  raw: ast.Expression | undefined,
  root: ast.TypeNode,
  name: ast.Identifier,
  values: readonly ContextRuntimeValue[],
) {
  const query = name.parent;
  const property = query.parent;
  if (
    !ast.isTypeQueryNode(query) ||
    query.exprName !== name ||
    !ast.isPropertySignatureDeclaration(property) ||
    property.type !== query ||
    property.parent !== root ||
    !ast.isIdentifier(property.name)
  ) {
    return;
  }
  const key = property.name.text;
  const matches = values.filter((v) => v.property === key);
  const value = raw && runtimeField(raw, key);
  const symbol = value && binding(checker, value);
  if (
    matches.length !== 1 ||
    !symbol ||
    !(symbol.flags & SymbolFlags.Alias) ||
    symbol.id !== checker.getSymbolAtLocation(name)?.id
  ) {
    return;
  }
  const decls = checker.getAliasedSymbol(symbol).declarations.map((d) => d.resolve());
  if (decls.some((d) => !d)) {
    return;
  }
  const anchors = decls
    .map((d) => d && JSON.stringify([d.getSourceFile().fileName, d.getText()]))
    .sort();
  return JSON.stringify(anchors) === JSON.stringify(matches[0].ref.declarations)
    ? matches[0]
    : undefined;
}

/** The private peer's query and actual raw value must be the same native
 * import alias, not merely two assignable functions. The configured loader
 * separately verifies the executable identity of the real emitted import. */
export function callerRuntimeQuery(
  project: Project,
  raw: ast.Expression,
  name: ast.Node,
  value: ContextRuntimeValue,
) {
  const query = name.parent;
  if (!ast.isIdentifier(name) || !ast.isTypeQueryNode(query) || query.exprName !== name) {
    return false;
  }
  const use = runtimeField(raw, value.property, "rendered");
  const symbol = use && binding(project.checker, use);
  const d = symbol?.declarations.length === 1 && symbol.declarations[0].resolve();
  if (
    !symbol ||
    symbol.id !== project.checker.getSymbolAtLocation(name)?.id ||
    !d ||
    !ast.isImportSpecifier(d)
  ) {
    return false;
  }
  const rebound = runtimeReference(project, d, value.ref.at);
  return (
    rebound.exportName === value.ref.exportName &&
    rebound.target === value.ref.target &&
    JSON.stringify(rebound.declarations) === JSON.stringify(value.ref.declarations)
  );
}
