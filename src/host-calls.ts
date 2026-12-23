/** Compile native builder call sites, not JS call graphs. A signature describes
 * the instantiation; the value must independently name the registered export. */
import * as ts from "typescript/ast";
import {
  type Checker,
  isErrorType,
  isLiteralType,
  SymbolFlags,
  type Type,
  TypeFlags,
} from "typescript/sync";
import { reflect } from "./compiler-reflect.ts";
import type { ReflectedType } from "./compiler-types.ts";
import type { DefinitionDiagnostic } from "./definition-diagnostic.ts";
import type { HostProject, HostSource } from "./host-project.ts";
import type { Rewrite, SourceMap } from "./staging.ts";

export interface BuilderId {
  readonly file: string;
  readonly name: string;
}
export type HostSlot =
  { readonly outer: BuilderId; readonly index: number } | { readonly closed: () => ReflectedType };
export interface HostCall {
  readonly target: BuilderId;
  readonly slots: readonly HostSlot[];
  readonly location: string;
}

function exported(project: HostProject, declaration: ts.Node | undefined) {
  if (
    !declaration ||
    !ts.isFunctionDeclaration(declaration) ||
    !declaration.name ||
    !declaration.body ||
    !ts.isSourceFile(declaration.parent) ||
    !declaration.getModifiers()?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
  ) {
    return;
  }
  const u = project.sourceOf(declaration.getSourceFile());
  if (u) {
    return { declaration, id: { file: u.key, name: declaration.name.text } };
  }
}
export function builderReference(project: HostProject, expr: ts.Expression) {
  if (!ts.isIdentifier(expr)) {
    return;
  }
  if (project.configured) {
    return exported(project, project.configured.declaration(expr));
  }
  const c = project.checker;
  const symbol = c.getSymbolAtLocation(expr);
  const actual = symbol && (symbol.flags & SymbolFlags.Alias ? c.getAliasedSymbol(symbol) : symbol);
  return actual?.declarations.length === 1
    ? exported(project, actual.declarations[0].resolve())
    : undefined;
}

// Only follow value-preserving syntax and immutable, inferred aliases. A
// callable type (even typeof inner<number>) can describe a different value.
function callTarget(project: HostProject, call: ts.CallExpression) {
  let value = call.expression;
  let typeArguments = call.typeArguments;
  const seen = new Set<ts.VariableDeclaration>();
  while (true) {
    const native = project.configured?.unwrap(value);
    if (native) {
      value = native;
      continue;
    }
    if (ts.isParenthesizedExpression(value) || ts.isNonNullExpression(value)) {
      value = value.expression;
      continue;
    }
    if (ts.isExpressionWithTypeArguments(value)) {
      typeArguments ??= value.typeArguments;
      value = value.expression;
      continue;
    }
    if (!ts.isIdentifier(value)) {
      return;
    }
    const macro = builderReference(project, value);
    if (macro) {
      return { macro, typeArguments };
    }
    const symbol = project.checker.getSymbolAtLocation(value);
    const d = symbol?.declarations.length === 1 && symbol.declarations[0].resolve();
    if (
      !d ||
      !ts.isVariableDeclaration(d) ||
      !ts.isIdentifier(d.name) ||
      d.type ||
      !d.initializer ||
      !ts.isVariableDeclarationList(d.parent) ||
      (d.parent.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const ||
      seen.has(d)
    ) {
      return;
    }
    seen.add(d);
    value = d.initializer;
  }
}

function literalOrIntrinsic(t: Type) {
  return (
    isLiteralType(t) ||
    !!(
      t.flags &
      (TypeFlags.String |
        TypeFlags.Number |
        TypeFlags.Boolean |
        TypeFlags.BigInt |
        TypeFlags.ESSymbol |
        TypeFlags.Void |
        TypeFlags.Null |
        TypeFlags.Undefined |
        TypeFlags.Never |
        TypeFlags.Unknown |
        TypeFlags.Any)
    )
  );
}

// Explicit type syntax with only module/lib origins (or declarations inside
// the node itself) does not depend on the current generic invocation. The
// native slot above, not this syntax or structural assignability, supplies T.
function explicitlyClosed(c: Checker, node: ts.TypeNode) {
  let closed = true;
  const visit = (n: ts.Node): void => {
    if (!closed) {
      return;
    }
    if (ts.isThisTypeNode(n) || ts.isPrivateIdentifier(n)) {
      closed = false;
      return;
    }
    if (ts.isIdentifier(n)) {
      const own = c.getSymbolAtLocation(n);
      const target = own && (own.flags & SymbolFlags.Alias ? c.getAliasedSymbol(own) : own);
      if (!target) {
        closed = false;
        return;
      }
      for (const handle of target.declarations) {
        const d = handle.resolve();
        if (!d) {
          closed = false;
          return;
        }
        if (
          d.getSourceFile() === node.getSourceFile() &&
          d.getStart() >= node.getStart() &&
          d.end <= node.end
        ) {
          continue;
        }
        // A class parameter is just as erased as a helper's parameter. Only
        // parameters declared inside this closed type (e.g. a generic call
        // signature) are independent of an unknown enclosing instantiation.
        if (ts.isTypeParameterDeclaration(d)) {
          closed = false;
          return;
        }
        for (let p = d.parent; p && !ts.isSourceFile(p); p = p.parent) {
          if (ts.isFunctionLike(p)) {
            closed = false;
            return;
          }
        }
      }
    }
    n.forEachChild(visit);
  };
  visit(node);
  return closed;
}

export function hostCalls(
  project: HostProject,
  unit: HostSource,
  file: ts.SourceFile,
  map: SourceMap,
  runtimeName: string,
) {
  const c = project.checker;
  const calls: HostCall[] = [];
  const edits: Rewrite[] = [];
  const diagnostics: DefinitionDiagnostic[] = [];
  function plan(n: ts.CallExpression) {
    const span = n.expression;
    const configured = project.configured?.range(span, map);
    const from = configured?.from ?? map.fromGenerated(span.getStart());
    const to = configured?.to ?? map.fromGenerated(span.end - 1);
    if (from?.stage !== 0 || !to) {
      return;
    }
    const target = callTarget(project, n);
    if (!target) {
      return;
    }
    const { macro, typeArguments } = target;
    const report = (message: string) =>
      diagnostics.push({
        file: unit.key,
        start: from.start,
        length: to.start - from.start + 1,
        code: "MP_INTRINSIC",
        message,
        related: [],
      });
    const sig = c.getResolvedSignature(n);
    if (
      !sig ||
      !(project.configured
        ? project.configured.signature(macro.declaration, sig, "build")
        : sig.declaration?.resolve() === macro.declaration)
    ) {
      report(
        "This macro requires a direct call or a native-certified specialization of its actual declaration.",
      );
      return;
    }
    const params = macro.declaration.typeParameters ?? [];
    const actual = c.getTypeArgumentsForResolvedSignature(sig);
    if (actual.length !== params.length || actual.some(isErrorType)) {
      report("No complete native type argument evidence for this builder call.");
      return;
    }
    const slots: HostSlot[] = [];
    for (const [i, t] of actual.entries()) {
      const d = t.getSymbol()?.declarations[0]?.resolve();
      if (t.flags & TypeFlags.TypeParameter && d && ts.isTypeParameterDeclaration(d)) {
        const outer = exported(project, d.parent);
        const index = outer?.declaration.typeParameters?.indexOf(d) ?? -1;
        if (!outer || index < 0) {
          report(
            "A builder slot cannot borrow an ordinary helper's generic type parameter; pass an explicit Type witness to the helper instead.",
          );
          return;
        }
        slots.push({ outer: outer.id, index });
      } else {
        // A declared default is a candidate, not evidence that TS chose it:
        // inference or substitution can produce a different slot. Compare
        // bound native types before using the default as a closed recipe.
        const fallback = params[i].defaultType;
        const source =
          typeArguments?.[i] ??
          (fallback && c.getTypeFromTypeNode(fallback).id === t.id ? fallback : undefined);
        if (!literalOrIntrinsic(t) && !(source && explicitlyClosed(c, source))) {
          report(
            "This builder type argument needs an unsupported generic substitution. Forward a parameter directly, supply an independently closed type, or pass a Type witness to an ordinary helper.",
          );
          return;
        }
        slots.push({ closed: () => reflect(c, t, source ?? n) });
      }
    }
    const lines = unit.source.slice(0, from.start).split(/\r\n|[\r\n\u2028\u2029]/u);
    const location = `${unit.key}:${lines.length}:${lines[lines.length - 1].length + 1}`;
    const idx = calls.push({ target: macro.id, slots, location }) - 1;
    // Read the actual callee at the original evaluation point, including
    // its TDZ check. Leave every non-call use to TypeScript's native erasure.
    const callee = unit.source.slice(from.start, to.start + 1);
    edits.push({
      start: from.start,
      end: to.start + 1,
      text: `${runtimeName}.bind(${idx},${callee})`,
    });
  }
  function visit(n: ts.Node) {
    if (n.getStart() >= unit.projection.implementationEnd) {
      return;
    }
    if (ts.isCallExpression(n)) {
      plan(n);
    }
    n.forEachChild(visit);
  }
  visit(file);
  return { calls, edits, diagnostics };
}
