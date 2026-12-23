import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { planConfigured } from "./configured-project.ts";
import {
  checkProjectOutputRoot,
  publishProjectOutputs,
  readProjectOwnership,
} from "./project-publication.ts";

export interface ConfiguredCommand {
  readonly command: "check" | "build" | "expand";
  readonly project: string;
  readonly entry?: string;
}

/** Only an explicit configured invocation uses the disk project host. */
export async function runConfigured(request: ConfiguredCommand): Promise<void> {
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
  const plan = planConfigured(admission);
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
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Publication cancelled."));
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    await publishProjectOutputs(owner, {
      outDir: plan.outDir,
      mode: plan.declarationOnly ? "declarations" : "full",
      files: plan.files,
      inputs: plan.inputs,
      signal: controller.signal,
      revalidate: () => {
        // Recheck this nonexecuting native view while the publisher holds its locks.
        // A future executable expansion cannot run builders a second time here.
        const fresh = planConfigured(admission);
        if (
          plan.revision !== fresh.revision ||
          plan.files.size !== fresh.files.size ||
          [...plan.files].some(([name, value]) => fresh.files.get(name) !== value)
        ) {
          throw new Error("Project inputs or output plan changed during the build; retry.");
        }
      },
    });
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
