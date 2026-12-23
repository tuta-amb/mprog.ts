import type { CaptureEdit } from "./capture.ts";
import type { ResultBoundary } from "./compiler-proof.ts";

export interface PendingResult {
  readonly file: string;
  readonly start: number;
  end: number;
  boundary: ResultBoundary;
  readonly directNever: boolean;
  readonly operand: { readonly start: number; end: number };
  readonly prefix: string;
  readonly suffix: string;
}

/** While an outer proof is pending, only a surviving call within its uncast
 * operand may make edits. Its unchanged reference call and type anchors are
 * before the operand. A separately linked import appended after the proof
 * cannot move it. Never infer ownership from lookalike user syntax. */
export function rebaseResults(
  results: readonly PendingResult[],
  file: string,
  edits: readonly CaptureEdit[],
) {
  for (const result of results) {
    let delta = 0;
    for (const edit of edits) {
      if (file === result.file && edit.start >= result.end) {
        continue;
      }
      if (
        file !== result.file ||
        edit.start < result.operand.start ||
        edit.end > result.operand.end
      ) {
        throw new Error("A residual macro edit crossed its owning result boundary");
      }
      delta += edit.text.length - (edit.end - edit.start);
    }
    result.end += delta;
    result.operand.end += delta;
    result.boundary = {
      ...result.boundary,
      witness: { start: result.boundary.witness.start, end: result.boundary.witness.end + delta },
    };
  }
}
