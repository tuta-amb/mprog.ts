/** Installed compiler API. Native compiler handles, builder registration,
 * and test injection belong to the driver, not the consumer's type graph. */
import { compileProject as compile } from "./compiler.ts";

export interface CompilerOptions {
  readonly entry: string;
  readonly files: Readonly<Record<string, string>>;
  readonly maxRounds?: number;
}
export interface CompileResult {
  readonly expanded: Record<string, string>;
  readonly js: Record<string, string>;
  readonly rounds: number;
}

export function compileProject({
  entry,
  files,
  maxRounds,
}: CompilerOptions): Promise<CompileResult> {
  return compile({ entry, files, maxRounds });
}
