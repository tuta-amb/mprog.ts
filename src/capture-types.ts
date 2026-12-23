/** Internal boundary between the native caller checker and fragment rendering.
 * A capture's identity, not just its text, refers to its binding evidence.
 * Ranges are half-open UTF-16 offsets in the returned expansion text.
 */
export interface CapturedExpression {
  readonly text: string;
}
export interface CaptureOccurrence {
  readonly typeHole?: string;
  readonly start: number;
  readonly end: number;
  readonly capture: CapturedExpression;
}
/** An authenticated direct macro reference in generated application syntax.
 * None of these names or source ranges come from inspecting user strings. */
export interface ResidualTarget {
  readonly file: string;
  readonly name: string;
}
export interface ResidualCallee {
  readonly start: number;
  readonly end: number;
  readonly target: ResidualTarget;
  readonly at: string;
}
export interface RuntimeOccurrence {
  readonly start: number;
  readonly end: number;
  readonly ref: import("./configured-runtime.ts").RuntimeReference;
}
export interface RenderedExpression {
  readonly runtimeImports?: readonly RuntimeOccurrence[];
  readonly types?: readonly import("./type-recipe.ts").TypeOccurrence[];
  readonly callees?: readonly ResidualCallee[];
  readonly text: string;
  readonly occurrences: readonly CaptureOccurrence[];
}
