/** UTF-16 offsets into the author's file, never the definition projection. */
export interface DefinitionLocation {
  readonly file: string;
  readonly start: number;
  readonly length: number;
  readonly message: string;
}
export interface DefinitionDiagnostic extends DefinitionLocation {
  readonly code:
    | `TS${number}`
    | "MP_READ"
    | "MP_STAGE"
    | "MP_CONTRACT"
    | "MP_IMPORT"
    | "MP_INTRINSIC";
  readonly related: readonly DefinitionLocation[];
}

export class MacroDefinitionError extends Error {
  readonly diagnostics: readonly DefinitionDiagnostic[];

  static fromWorker(
    message: string,
    diagnostics: readonly DefinitionDiagnostic[],
  ): MacroDefinitionError {
    return new MacroDefinitionError(diagnostics, message);
  }

  constructor(
    diagnostics: readonly DefinitionDiagnostic[],
    sources: ReadonlyMap<string, string> | string,
  ) {
    function format(location: DefinitionLocation) {
      const source = typeof sources !== "string" ? sources.get(location.file) : undefined;
      if (source === undefined) {
        return location.file;
      }
      const lines = source.slice(0, location.start).split(/\r\n|[\n\r\u2028\u2029]/);
      return `${location.file}:${lines.length}:${lines[lines.length - 1].length + 1}`;
    }
    super(
      typeof sources === "string"
        ? sources
        : diagnostics
            .map((d) =>
              [
                `${format(d)}: ${d.code}: ${d.message}`,
                ...d.related.map((r) => `  ${format(r)}: ${r.message}`),
              ].join("\n"),
            )
            .join("\n"),
    );
    this.name = "MacroDefinitionError";
    this.diagnostics = diagnostics;
  }
}
