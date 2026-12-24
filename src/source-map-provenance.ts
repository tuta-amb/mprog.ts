import type { Project } from "typescript/sync";

/** Private UTF-16 coverage of the final checked source. No checker, binding or build value crosses IPC. */
export type OriginRun =
  readonly [length: number] | readonly [length: number, source: string, offset: number];
export type MapProvenance = readonly (readonly [file: string, runs: readonly OriginRun[]])[];

export function emitsSourceMaps(options: Project["parsedCommandLine"]["options"]): boolean {
  return (
    !options.noEmit &&
    Boolean(
      options.declarationMap ||
        (!options.emitDeclarationOnly && (options.sourceMap || options.inlineSourceMap)),
    )
  );
}

/** Consecutive generated text has no origin. Exact intervals can merge only when
 * both their expanded and original coordinates are consecutive in the same file. */
export function appendOriginRun(runs: OriginRun[], next: OriginRun): void {
  const previous = runs.at(-1);
  if (previous?.length === 1 && next.length === 1) {
    runs[runs.length - 1] = [previous[0] + next[0]];
  } else if (
    previous?.length === 3 &&
    next.length === 3 &&
    previous[1] === next[1] &&
    previous[2] + previous[0] === next[2]
  ) {
    runs[runs.length - 1] = [previous[0] + next[0], previous[1], previous[2]];
  } else {
    runs.push(next);
  }
}
