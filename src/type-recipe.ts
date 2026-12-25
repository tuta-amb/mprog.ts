import * as ast from "typescript/ast";
import {
  type Checker,
  TypeFlags as F,
  type Symbol as NativeSymbol,
  NodeBuilderFlags,
  type Type,
} from "typescript/sync";
import type { CapturedExpression } from "./capture-types.ts";
import { callerTypeSource } from "./compiler-result.ts";

/** Only source data crosses a checker lifetime. Paths are replayed on the
 * original, instantiated native slot in the check-only program. */
/** Numeric steps are only legal for native arrays/tuples. Unordered members
 * and unaddressable keys require an unambiguous native declaration. */
export type NamedStep = { readonly member: string } | { readonly field: string };
export type DeclarationAnchor = (declaration: ast.Node, position?: number) => string | undefined;
export type TypeOrigin =
  | { readonly slot: number; readonly path: readonly (string | number | NamedStep)[] }
  // A proven inline caller function is a separate source of native evidence.
  // It denotes a particular original argument, not the corresponding
  // argument of whichever macro eventually returns the saved syntax.
  | { readonly argument: number; readonly receipt: CapturedExpression }
  | { readonly scalar: string };
export interface TypeRecipe {
  readonly text: string;
  readonly origin: TypeOrigin;
  /** Exact application syntax, with its existing capture/clone evidence. */
  readonly copy?: { readonly offset: number; readonly capture: CapturedExpression };
}
export interface TypeOccurrence {
  readonly start: number;
  readonly end: number;
  readonly at: string;
  readonly origin: TypeOrigin;
  readonly authored: boolean;
}
export interface ReflectionSite {
  readonly anchor: DeclarationAnchor;
  readonly slot: number;
  readonly print: (type: ast.TypeNode) => string;
  readonly capture: (source: ast.TypeNode | ast.Expression, query?: boolean) => CapturedExpression;
  readonly keys: (recipe: TypeRecipe) => ReadonlySet<string> | undefined;
}

/** Closed literals and keywords carry their native primitive identity without
 * transporting a build-module binding. An enum member is not its integer. */
export function scalarSpelling(c: Checker, t: Type): string | undefined {
  if (t.isErrorType() || t.flags & F.EnumLiteral) {
    return;
  }
  if (t.id === c.getBooleanType().id) {
    return "boolean";
  }
  // TS preserves overflowing literals as signed infinities. JSON would
  // collapse both to null, including when checking the rebound candidate.
  if (t.isNumberLiteralType()) {
    if (t.value === Infinity) {
      return "1e309";
    }
    if (t.value === -Infinity) {
      return "-1e309";
    }
    return Number.isFinite(t.value) ? String(t.value) : undefined;
  }
  if (t.isLiteralType()) {
    return typeof t.value === "bigint" ? `${t.value}n` : JSON.stringify(t.value);
  }
  const names: readonly (readonly [F, string])[] = [
    [F.String, "string"],
    [F.Number, "number"],
    [F.BigInt, "bigint"],
    [F.ESSymbol, "symbol"],
    [F.Never, "never"],
    [F.Unknown, "unknown"],
    [F.Undefined, "undefined"],
    [F.Void, "void"],
    [F.Null, "null"],
    [F.Any, "any"],
    [F.NonPrimitive, "object"],
  ];
  return names.find(([flags]) => t.flags === flags)?.[1];
}
export function closedRecipe(c: Checker, t: Type): TypeRecipe | undefined {
  const text = scalarSpelling(c, t);
  return text === undefined ? undefined : { text, origin: { scalar: text } };
}

function portable(node: ast.Node): boolean {
  if (
    ast.isImportTypeNode(node) &&
    ast.isLiteralTypeNode(node.argument) &&
    ast.isStringLiteral(node.argument.literal) &&
    /^(?:file:|[/\\]|[A-Za-z]:[/\\])/iu.test(node.argument.literal.text)
  ) {
    return false;
  }
  return !node.forEachChild((child) => !portable(child) || undefined);
}

export function applicationRecipe(
  checker: Checker,
  t: Type,
  call: ast.CallExpression,
  application: ReflectionSite,
): TypeRecipe | undefined {
  const origin = { slot: application.slot, path: [] };
  const explicit = call.typeArguments?.[application.slot];
  if (explicit) {
    const capture = application.capture(explicit);
    return { text: capture.text, origin, copy: { offset: 0, capture } };
  }
  const source = callerTypeSource(checker, t, call);
  if (source) {
    const capture = application.capture(source.node, source.query);
    const prefix = source.query ? "typeof " : "";
    return { text: prefix + capture.text, origin, copy: { offset: prefix.length, capture } };
  }
  const candidate = checker.typeToTypeNode(t, call, NodeBuilderFlags.NoTruncation);
  return candidate && portable(candidate)
    ? { text: application.print(candidate).trim(), origin }
    : undefined;
}

export function applicationAnchor(call: ast.Node, external: DeclarationAnchor): DeclarationAnchor {
  // A declaration literally inside the call (e.g. an inline [uniqueKey]
  // property) appears in the proof as a fresh copy of that exact native node.
  // Same local byte and kind within this authenticated call, not global offset.
  const file = call.getSourceFile().fileName;
  const start = call.getStart();
  return (node) =>
    node.getSourceFile().fileName === file && node.getStart() >= start && node.end <= call.end
      ? `application:${node.kind}:${node.getStart() - start}`
      : external(node);
}
/** Only actual declarations qualify. Two instantiations of the same generic
 * declaration may share this selector; replay must reject that ambiguity. */
export function declarationKey(symbol: NativeSymbol | undefined, anchor: DeclarationAnchor) {
  if (!symbol?.declarations.length) {
    return;
  }
  const keys: string[] = [];
  for (const handle of symbol.declarations) {
    const decl = handle.resolve();
    const key = decl && anchor(decl);
    if (key === undefined) {
      return;
    }
    keys.push(key);
  }
  return JSON.stringify(keys.sort());
}
export function namedRecipe(
  c: Checker,
  t: Type,
  site: ast.Node,
  application: ReflectionSite | undefined,
  parent: () => TypeRecipe | undefined,
  symbol: NativeSymbol | undefined,
  kind: "field" | "member",
): TypeRecipe | undefined {
  const intrinsic = closedRecipe(c, t);
  if (intrinsic || !application) {
    return intrinsic;
  }
  const key = declarationKey(symbol, applicationAnchor(site, application.anchor));
  const base = parent();
  if (key === undefined || !base || !("slot" in base.origin)) {
    return;
  }
  const node = c.typeToTypeNode(t, site, NodeBuilderFlags.NoTruncation);
  if (node && portable(node)) {
    const step = kind === "field" ? { field: key } : { member: key };
    return {
      text: application.print(node).trim(),
      origin: { slot: base.origin.slot, path: [...base.origin.path, step] },
    };
  }
}

/** Preserve the parent recipe. In particular, a hidden field type can be
 * expressible as (typeof model)["row"] without ever naming its declaration. */
export function projectionRecipe(
  parent: TypeRecipe | undefined,
  step: string | number,
  index: string,
): TypeRecipe | undefined {
  if (!parent || !("slot" in parent.origin)) {
    return;
  }
  return {
    text: `(${parent.text})[${index}]`,
    origin: { slot: parent.origin.slot, path: [...parent.origin.path, step] },
    copy: parent.copy && { offset: parent.copy.offset + 1, capture: parent.copy.capture },
  };
}
