import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type RuntimeProof, verifyRuntimeProof } from "./configured-runtime.ts";
import { workerArguments } from "./worker-protocol.ts";

/** Recheck with a fresh native ESM resolution cache. Never import an application
 * or preload a user's launcher a second time at the publication cutoff. */
export function revalidateRuntimeProofs(proofs: readonly RuntimeProof[]): void {
  if (!proofs.length) {
    return;
  }
  const result = spawnSync(
    process.execPath,
    [
      ...workerArguments(process.execArgv),
      "--experimental-import-meta-resolve",
      fileURLToPath(import.meta.url),
    ],
    {
      env: { ...process.env, NODE_OPTIONS: "" },
      input: JSON.stringify(proofs),
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      result.error?.message ||
        result.stderr.trim() ||
        "Runtime import revalidation did not complete.",
    );
  }
}
if (import.meta.main) {
  try {
    const proofs: RuntimeProof[] = JSON.parse(readFileSync(0, "utf8"));
    for (const proof of proofs) {
      verifyRuntimeProof(proof);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
