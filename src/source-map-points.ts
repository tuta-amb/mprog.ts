import { decode, encode, type SourceMapSegment } from "@jridgewell/sourcemap-codec";
import * as ts from "typescript/ast";
import type { Project } from "typescript/sync";
import { mapError } from "./source-map-address.ts";
import type { MapProvenance, OriginRun } from "./source-map-provenance.ts";

export interface Projection {
  readonly final: ts.SourceFile;
  readonly runs: readonly OriginRun[];
  readonly ends: readonly number[];
}

interface OriginalSource {
  readonly file: ts.SourceFile;
  readonly text: string;
}

/** Only native ordinary application members may donate text. File names in
 * a worker result or map never cause a read from the filesystem. */
export function certifyOrigins(
  original: Project,
  final: Project,
  applications: ReadonlySet<string>,
  expanded: ReadonlyMap<string, string>,
  proof: MapProvenance | undefined,
) {
  const sources = new Map<string, OriginalSource>();
  const changed = new Map<string, Projection>();
  if (!proof) {
    mapError("configured project", "the worker did not supply source-map provenance");
  }
  const rows = new Map(proof);
  if (rows.size !== proof.length || [...rows.keys()].some((n) => !applications.has(n))) {
    mapError("configured project", "duplicate or unknown application in provenance");
  }
  for (const name of applications) {
    const source = original.program.getSourceFile(name);
    const metadata = original.program.getSourceFileMetadata(name);
    if (
      !source ||
      source.fileName !== name ||
      source.canonicalSourceFileName ||
      source.isDeclarationFile ||
      source.contentMapper ||
      metadata?.isDefaultLibrary ||
      metadata?.isFromExternalLibrary
    ) {
      mapError(name, "provenance requires an original native application source");
    }
    // TS7's originalText getter decodes its full UTF-8 buffer on every read.
    sources.set(name, { file: source, text: source.originalText });
  }
  for (const [name, source] of sources) {
    const text = expanded.get(name);
    const sf = final.program.getSourceFile(name);
    if (text === undefined || (sf && (sf.fileName !== name || sf.originalText !== text))) {
      mapError(name, "candidate text differs from the checked native application");
    }
    const runs = rows.get(name);
    if (!runs) {
      if (source.text !== text) {
        mapError(name, "changed application is missing provenance");
      }
      continue;
    }
    const ends: number[] = [];
    let start = 0;
    let identity = source.text.length === text.length;
    for (const run of runs) {
      const [length, from, offset] = run;
      const end = start + length;
      if (
        (run.length !== 1 && run.length !== 3) ||
        !Number.isSafeInteger(length) ||
        length <= 0 ||
        end > text.length
      ) {
        mapError(name, "invalid provenance coverage");
      }
      if (run.length === 3) {
        const [, file, offset] = run;
        const origin = sources.get(file);
        if (
          !origin ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset + length > origin.text.length ||
          origin.text.slice(offset, offset + length) !== text.slice(start, end)
        ) {
          mapError(name, "provenance does not match the original native source slice");
        }
      }
      identity &&= from === name && offset === start;
      ends.push(end);
      start = end;
    }
    if (start !== text.length) {
      mapError(name, "incomplete provenance coverage");
    }
    if (!identity && sf) {
      changed.set(name, { final: sf, runs, ends });
    }
  }
  return { sources, changed };
}

function offsetAt(
  text: string,
  starts: readonly number[],
  line: number,
  column: number,
  owner: string,
) {
  const start = starts[line];
  const next = starts[line + 1];
  let end = next ?? text.length;
  if (next !== undefined) {
    end--;
    if (text[end] === "\n" && end > start && text[end - 1] === "\r") {
      end--;
    }
  }
  if (start === undefined || !Number.isSafeInteger(column) || column < 0 || column > end - start) {
    mapError(owner, "native mapping point lies outside its actual line");
  }
  return start + column;
}

/** Half-open runs are searched independently: native declarations, hoisting
 * and repeated captures need not visit original offsets in source order. */
function locate(plan: Projection, offset: number) {
  let lo = 0;
  let hi = plan.ends.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offset < plan.ends[mid]) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

export interface NativeMap {
  readonly version: 3;
  readonly file: string;
  readonly sourceRoot?: string;
  readonly sources: readonly string[];
  readonly sourcesContent?: readonly string[];
  readonly names: readonly string[];
  readonly mappings: string;
}

export function remapPoints(
  map: NativeMap,
  product: string,
  plan: Projection,
  sources: ReadonlyMap<string, OriginalSource>,
  sourceIndex: (file: string) => number,
) {
  const owner = plan.final.fileName;
  const lines = decode(map.mappings);
  if (encode(lines) !== map.mappings) {
    mapError(owner, "malformed or unsorted native mapping segments");
  }
  const code = product.startsWith("\uFEFF") ? product.slice(1) : product;
  const generated = ts.computeLineStarts(code);
  if (lines.length > generated.length) {
    mapError(owner, "native mappings exceed the generated product");
  }
  const text = plan.final.originalText;
  const starts = plan.final.getLineStarts();
  const names: string[] = [];
  const named = new Map<string, number>();
  for (const [lineNumber, line] of lines.entries()) {
    for (const [i, segment] of line.entries()) {
      const [col, source, lineNo, column, name] = segment;
      offsetAt(code, generated, lineNumber, col, owner);
      if (segment.length === 1) {
        continue;
      }
      if (
        source !== 0 ||
        lineNo === undefined ||
        column === undefined ||
        (name !== undefined && map.names[name] === undefined)
      ) {
        mapError(owner, "native point references an invalid source or name");
      }
      const offset = offsetAt(text, starts, lineNo, column, owner);
      const atEnd = offset === text.length;
      const runIndex = atEnd ? plan.runs.length - 1 : locate(plan, offset);
      const run = plan.runs[runIndex];
      let point: SourceMapSegment = [col];
      if (run?.length === 3) {
        const [length, file, origin] = run;
        const original = sources.get(file);
        if (!original) {
          mapError(owner, "original source disappeared");
        }
        if (!atEnd || origin + length === original.text.length) {
          const sf = original.file;
          const position = origin + offset - (plan.ends[runIndex] - length);
          const loc = sf.getLineAndCharacterOfPosition(position);
          point = [col, sourceIndex(file), loc.line, loc.character];
          if (name !== undefined && !atEnd) {
            const token = ts.getTokenAtPosition(sf, position);
            const spelling = map.names[name];
            if (
              ts.isIdentifier(token) &&
              token.getStart() === position &&
              token.end <= origin + length &&
              token.getText() === spelling
            ) {
              const index = named.get(spelling) ?? names.length;
              if (!named.has(spelling)) {
                names.push(spelling);
                named.set(spelling, index);
              }
              point = [col, point[1], loc.line, loc.character, index];
            }
          }
        }
      }
      line[i] = point;
    }
  }
  // Node 24 does not recognize a terminal one-field barrier without a delimiter.
  // An actual following trailer line permits an empty map line, not a fake point.
  if (lines.at(-1)?.at(-1)?.length === 1 && lines.length < generated.length) {
    lines.push([]);
  }
  return { mappings: encode(lines), names };
}
