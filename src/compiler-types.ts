import type { CompilerOptions as PublicCompilerOptions } from "./api.ts";
import type { RenderedExpression } from "./capture-types.ts";
import type { MacroShim } from "./compiler-shim.ts";
import type { BuildSite } from "./worker-protocol.ts";

/** Compiler-facing macro ABI. Type metadata belongs to a single active invocation. */
export type ReflectedKind =
  | "string"
  | "number"
  | "boolean"
  | "bigint"
  | "symbol"
  | "null"
  | "undefined"
  | "void"
  | "never"
  | "any"
  | "unknown"
  | "literal"
  | "union"
  | "intersection"
  | "array"
  | "tuple"
  | "object"
  | "function"
  | "other";
export interface ReflectedField {
  readonly name: string | undefined;
  readonly kind: ReflectedKind;
  readonly type: ReflectedType;
  readonly optional: boolean;
}
export interface ReflectedType {
  /** Private native evidence, demanded only for a surviving type hole. */
  readonly reify?: () => import("./type-recipe.ts").TypeRecipe | undefined;
  readonly name: string;
  readonly syntax: string;
  readonly finiteRecord: boolean;
  readonly kind: ReflectedKind;
  readonly value?: string | number | boolean | bigint;
  readonly fields: readonly ReflectedField[];
  readonly members: readonly ReflectedType[];
}
export interface InvocationSite {
  readonly file: string;
  readonly offset: number;
  readonly reservedNames: ReadonlySet<string>;
  readonly shadowedGlobals?: ReadonlySet<string>;
  readonly preservesGlobal?: (name: string, meaning: "value" | "type" | "namespace") => boolean;
}
export interface PreparedMacroModule {
  readonly shim: string;
  readonly typeParams: Readonly<Record<string, readonly string[]>>;
  readonly parameters: MacroShim["parameters"];
  invokeAnnotated?(
    name: string,
    args: readonly unknown[],
    types: Readonly<Record<string, ReflectedType>>,
    site: InvocationSite,
  ): RenderedExpression | Promise<RenderedExpression>;
  invoke(
    name: string,
    args: readonly unknown[],
    types: Readonly<Record<string, ReflectedType>>,
    site: InvocationSite,
  ): string | Promise<string>;
}
export interface CompilerOptions
  extends Pick<PublicCompilerOptions, "entry" | "files" | "maxRounds"> {
  readonly reportPhase?: (site: BuildSite | null) => Promise<void>;
  readonly prepareModule?: (
    filename: string,
    source: string,
  ) => PreparedMacroModule | Promise<PreparedMacroModule>;
}
export type { CompileResult } from "./api.ts";
