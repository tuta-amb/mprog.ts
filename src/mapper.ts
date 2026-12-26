/**
 * TypeScript 7.1 content mapper. This process sees *text*, never a capability
 * to invoke a macro. In particular do not use the executable module loader here.
 */
import { appendFileSync } from "node:fs";
import { SpanMapFeature, SpanMapKind } from "typescript/ast";
import {
  createMessageConnection,
  ErrorCodes,
  ResponseError,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node.js";
import { mapperKey, privateTransform } from "./author-peer-transport.ts";
import { MacroContractError, makeShim } from "./compiler-shim.ts";
import { originalRange, projectMacro } from "./projection.ts";

export type SourceSegment = [
  virtualStart: number,
  virtualLength: number,
  sourceStart: number,
  sourceLength: number,
  kind: SpanMapKind,
  features?: number,
];
interface VirtualFile {
  text: string;
  extension: ".ts";
  mappings: SourceSegment[];
}
interface MapperDiagnostic {
  messageText: string;
  start: number;
  length: number;
  code: number;
}
export interface Transform extends VirtualFile {
  supplemental?: VirtualFile[];
  diagnostics?: MapperDiagnostic[];
}

/** Remove only the rejected project-wide effects. Spaces preserve UTF-16
 * geometry and line endings; no editable segment may cover those spaces. */
function isolateEffects(
  file: VirtualFile,
  effects: MacroContractError["projectEffects"],
): VirtualFile {
  if (!effects.length) {
    return file;
  }
  let pos = 0;
  let text = "";
  for (const { start, end } of effects) {
    // native declarations and reference comments in source order
    if (end <= pos) {
      continue;
    }
    text +=
      file.text.slice(pos, Math.max(pos, start)) +
      file.text.slice(Math.max(pos, start), end).replace(/[^\r\n\u2028\u2029]/g, " ");
    pos = end;
  }
  const mappings: SourceSegment[] = [];
  for (const [v, size, s] of file.mappings) {
    let cursor = v;
    const until = (end: number) => {
      if (cursor < end) {
        mappings.push([cursor, end - cursor, s + cursor - v, end - cursor, 0]);
      }
    };
    for (const effect of effects) {
      if (effect.end <= cursor) {
        continue;
      }
      if (effect.start >= v + size) {
        break;
      }
      until(effect.start);
      cursor = effect.end;
    }
    until(v + size);
  }
  return { ...file, text: text + file.text.slice(pos), mappings };
}

/**
 * A caller imports the canonical file, so it sees the expanded return types.
 * TypeScript checks the supplemental implementation and routes editor requests
 * into its verbatim spans. Only those spans can accept source edits.
 */
export function transformMacro(source: string): Transform {
  const projected = projectMacro(source);
  const implementation = (projection = projected, companions = ""): VirtualFile => {
    const hovered = new Set(projection.hoverAliases.map((alias) => alias.generatedCopy));
    const mappings: SourceSegment[] = projection.spans
      .filter((s) => s.length > 0)
      .map((s): SourceSegment => {
        const segment: SourceSegment = [
          s.generatedStart,
          s.length,
          s.sourceStart,
          s.length,
          SpanMapKind.Verbatim,
        ];
        if (hovered.has(s.generatedStart)) {
          segment.push(SpanMapFeature.All & ~SpanMapFeature.Hover);
        }
        return segment;
      });
    for (const alias of projection.hoverAliases) {
      mappings.push([
        alias.generatedStart,
        alias.generatedLength,
        alias.sourceStart,
        alias.sourceLength,
        SpanMapKind.Alias,
        SpanMapFeature.Hover,
      ]);
    }
    mappings.sort((a, b) => a[0] - b[0]);
    return { extension: ".ts", text: projection.text + companions, mappings };
  };
  const diagnostics = projected.diagnostics.map((d) => ({
    code: 1001,
    messageText: d.message,
    start: d.start,
    length: d.length,
  }));
  const supplemental = [implementation()];
  try {
    const { shim, names, editor } = makeShim(
      projected.text.slice(0, projected.implementationEnd),
      projected,
    );
    if (editor) {
      supplemental[0] = implementation(projectMacro(source, editor.sites), editor.callerCompanions);
    }
    const bindings: SourceSegment[] = [];
    for (const n of names) {
      const r = originalRange(projected, n.projectedStart, n.length);
      if (!r || source.slice(r.start, r.end) !== shim.slice(n.shimStart, n.shimStart + n.length)) {
        continue;
      }
      // TS 7.1 SpanMapFeature: definition, type definition, implementation,
      // references, highlights and rename. Author-side hover, signature help and
      // completion belong to the supplemental implementation, not the erased ABI.
      const bindingFeatures = 8 | 16 | 32 | 64 | 128 | 256;
      bindings.push([n.shimStart, n.length, r.start, n.length, 0, bindingFeatures]);
    }
    return { extension: ".ts", text: shim, mappings: bindings, supplemental, diagnostics };
  } catch (error) {
    if (!(error instanceof MacroContractError)) {
      throw error;
    }
    // Malformed/incomplete signatures do not turn build-phase code into application
    // exports. Keep the editable body even when there is no safe public signature.
    if (!diagnostics.length || error.projectEffects.length) {
      for (const issue of error.issues) {
        const r = originalRange(projected, issue.projectedStart, issue.length);
        diagnostics.push({
          code: 1003,
          messageText: issue.message,
          start: r?.start ?? 0,
          length: r ? r.end - r.start : 0,
        });
      }
    }
    return {
      extension: ".ts",
      text: "export {};",
      mappings: [],
      supplemental: [isolateEffects(implementation(), error.projectEffects)],
      diagnostics,
    };
  }
}

export function serveMapper(): void {
  const server = createMessageConnection(
    new StreamMessageReader(process.stdin),
    new StreamMessageWriter(process.stdout),
  );
  const key = mapperKey();
  const projects = new Map<string, string>();
  server.onRequest("initialize", (params: { positionEncodings: string[] }) => {
    if (!params.positionEncodings.includes("utf-16")) {
      throw new ResponseError(ErrorCodes.InvalidParams, "mprog requires UTF-16 source positions");
    }
    return { positionEncoding: "utf-16", diagnosticSource: "mprog" };
  });
  server.onRequest(
    "openProject",
    (params: {
      projectHandle: string;
      configFileName: string;
      options?: Record<string, unknown>;
    }) => {
      projects.set(params.projectHandle, params.configFileName);
      return {
        optionDiagnostics: Object.keys(params.options ?? {}).map((key) => ({
          path: [key],
          messageText: `Unknown mprog content mapper option: ${key}`,
          code: 1002,
        })),
      };
    },
  );
  server.onRequest(
    "transform",
    (params: { projectHandle: string; fileName: string; content: string }) => {
      const config = projects.get(params.projectHandle);
      if (config === undefined) {
        throw new ResponseError(ErrorCodes.InvalidParams, "Project not open");
      }
      const result = privateTransform(key, config, params.fileName, params.content, transformMacro);
      if (process.env.MPROG_PROBE_MAPPER_TRACE) {
        appendFileSync(process.env.MPROG_PROBE_MAPPER_TRACE, JSON.stringify({
          ...params, content: undefined, config, cwd: process.cwd(), extension: result.extension,
          supplemental: result.supplemental?.map((s) => s.extension),
        }) + "\n");
      }
      return result;
    },
  );
  server.onRequest("closeProject", (params: { projectHandle: string }) => {
    projects.delete(params.projectHandle);
    return null;
  });
  server.listen();
}
if (import.meta.main) {
  serveMapper();
}
