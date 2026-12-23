import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { runConfiguredBuild } from "./build-worker.ts";
import { planConfigured } from "./configured-project.ts";
import { revalidateRuntimeProofs } from "./configured-runtime-cutoff.ts";
import {
  checkProjectOutputRoot,
  publishProjectOutputs,
  readProjectOwnership,
} from "./project-publication.ts";

export interface ConfiguredCommand {
  readonly command: "check" | "build" | "expand";
  readonly project: string;
  readonly entry?: string;
  readonly maxRounds?: number;
  readonly timeoutMs?: number;
}

/** Only an explicit configured invocation uses the disk project host. */
export async function runConfigured(
  request: ConfiguredCommand,
  signal: AbortSignal,
): Promise<void> {
  const path = resolve(request.project);
  const selected = statSync(path).isDirectory() ? join(path, "tsconfig.json") : path;
  const owner = readProjectOwnership(selected);
  const admission = {
    config: owner.config,
    entry: request.entry && resolve(request.entry),
    build: request.command === "build",
    removedPaths: owner.removedPaths,
    verifyOutputRoot: (outDir: string, inputs: Iterable<string>) =>
      checkProjectOutputRoot(owner, outDir, inputs),
  };
  const initial = planConfigured(admission);
  const candidate =
    initial.kind === "expansion"
      ? await runConfiguredBuild(
          {
            config: owner.config,
            removedPaths: owner.removedPaths,
            expectedRevision: initial.revision,
            maxRounds: request.maxRounds,
            timeoutMs: request.timeoutMs,
            signal,
          },
          request.command === "expand",
        )
      : undefined;
  const plan = candidate ? planConfigured(admission, candidate) : initial;
  if (plan.kind !== "ready") {
    throw new Error("The configured expansion did not produce a complete checked plan.");
  }
  const proofs = candidate?.runtimeProofs ?? [];
  if (!admission.build || plan.noEmit) {
    revalidateRuntimeProofs(proofs);
  }
  if (request.command === "expand") {
    if (plan.expanded === undefined) {
      throw new Error("No expanded source for the selected file.");
    }
    process.stdout.write(plan.expanded);
  }
  if (!admission.build || plan.noEmit) {
    return;
  }
  if (!plan.outDir) {
    throw new Error("A publishing project needs an outDir.");
  }
  await publishProjectOutputs(owner, {
    outDir: plan.outDir,
    mode: plan.declarationOnly ? "declarations" : "full",
    files: plan.files,
    inputs: plan.inputs,
    signal,
    revalidate: () => {
      // Re-open only the checked bytes, never replay authored initialization.
      const fresh = planConfigured(admission, candidate);
      revalidateRuntimeProofs(proofs);
      if (
        fresh.kind !== "ready" ||
        plan.revision !== fresh.revision ||
        plan.files.size !== fresh.files.size ||
        [...plan.files].some(([name, value]) => fresh.files.get(name) !== value)
      ) {
        throw new Error("Project inputs or output plan changed during the build; retry.");
      }
    },
  });
}
