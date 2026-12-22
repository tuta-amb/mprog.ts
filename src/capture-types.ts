/** Internal boundary between the native caller checker and fragment rendering.
 * A capture's identity, not just its text, refers to its binding evidence.
 * Ranges are half-open UTF-16 offsets in the returned expansion text.
 */
export interface CapturedExpression {
  readonly text: string;
}
export interface CaptureOccurrence {
  readonly start: number;
  readonly end: number;
  readonly capture: CapturedExpression;
}
export interface RenderedExpression {
  readonly text: string;
  readonly occurrences: readonly CaptureOccurrence[];
}
