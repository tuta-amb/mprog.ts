/** Installed compiler API. Native compiler handles, builder registration,
 * and test injection belong to the driver, not the consumer's type graph. */
import { runBuild } from "./build-worker.ts";

export interface CompilerOptions {
  readonly entry: string;
  readonly files: Readonly<Record<string, string>>;
  readonly maxRounds?: number;
  /** Whole checked-build deadline, in milliseconds (default 120,000). */
  readonly timeoutMs?: number;
  /** A standard AbortSignal fits without DOM or Node types in the consumer. */
  readonly signal?: {
    readonly aborted: boolean;
    addEventListener(type: "abort", listener: () => void): void;
    removeEventListener(type: "abort", listener: () => void): void;
  };
}
export interface CompileResult {
  readonly expanded: Record<string, string>;
  readonly js: Record<string, string>;
  readonly rounds: number;
}

export function compileProject(options: CompilerOptions): Promise<CompileResult> {
  return runBuild(options);
}
