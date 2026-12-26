import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  discoverConfiguredProject,
  runConfiguredBuild,
  runConfiguredPlan,
} from "./build-worker.ts";
import { nativeInputSpelling } from "./project-ownership.ts";
import {
  checkProjectOutputRoot,
  publishProjectOutputs,
  readProjectOwnership,
} from "./project-publication.ts";
import { DEFAULT_TIMEOUT_MS } from "./worker-protocol.ts";

interface Command {
  readonly command: "check" | "build" | "expand";
  readonly maxRounds?: number;
  readonly timeoutMs?: number;
}

type ConfiguredCommand = Command &
  (
    | { readonly project: string; readonly entry?: string }
    | { readonly project?: undefined; readonly entry: string }
  );

/** Discover or select the lexical config first. All subsequent native work
 * uses one pinned spelling and ownership mask, including positional membership. */
export async function runConfigured(
  request: ConfiguredCommand,
  signal: AbortSignal,
): Promise<void> {
  // One expiry covers native admission, demand, final planning and the last
  // integrity check under the publication lock. No phase renews the budget.
  const budget = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = performance.now() + budget;
  function remaining() {
    signal.throwIfAborted();
    const ms = Math.ceil(deadline - performance.now());
    if (ms < 1) {
      throw new Error(`Configured build timed out after ${budget} ms`);
    }
    return ms;
  }
  const controls = () => ({ signal, timeoutMs: remaining(), totalTimeoutMs: budget });
  remaining();
  const requestedEntry = request.entry && resolve(request.entry);
  function selectExplicit(path: string) {
    const lexical = resolve(path);
    return statSync(lexical).isDirectory() ? join(lexical, "tsconfig.json") : lexical;
  }
  const selected =
    request.project !== undefined
      ? selectExplicit(request.project)
      : await discoverConfiguredProject(resolve(request.entry), controls());
  const owner = readProjectOwnership(selected);
  // TS7's native output-path arithmetic is lexical, but module resolution
  // can expand genuine Windows 8.3 names. Mixed spellings can choose the
  // wrong declaration package format. Pin only proven plain OS aliases,
  // never other lexical project contexts. Keep the original owner for
  // publication and its independent physical-path guard.
  const config = nativeInputSpelling(owner.config);
  if (config !== owner.config && config !== owner.identity) {
    throw new Error(
      `The selected config changed while pinning its Windows spelling: ${owner.config}`,
    );
  }
  const entry =
    requestedEntry && config === owner.identity
      ? nativeInputSpelling(requestedEntry)
      : requestedEntry;
  if (
    request.project === undefined &&
    entry &&
    (entry !== requestedEntry || config !== owner.config)
  ) {
    const pinned = await discoverConfiguredProject(entry, controls());
    if (nativeInputSpelling(pinned) !== config) {
      throw new Error(
        `The native default project changed while pinning the Windows input spelling: ${selected}`,
      );
    }
  }
  const admission = {
    config,
    entry,
    build: request.command === "build",
    removedPaths: owner.removedPaths,
  };
  type Candidate = Awaited<ReturnType<typeof runConfiguredBuild>>;
  function plan(candidate?: Candidate) {
    return runConfiguredPlan({ ...admission, ...controls(), candidate });
  }
  const initial = await plan();
  if (admission.build && !initial.noEmit) {
    if (!initial.outDir) {
      throw new Error("A publishing project needs an outDir.");
    }
    // We authorize the worker only after validating the plan's real root and
    // current inputs against the same owner used to mask prior products.
    checkProjectOutputRoot(owner, initial.outDir, initial.inputs);
  }
  const candidate =
    initial.kind === "expansion"
      ? await runConfiguredBuild(
          {
            config,
            removedPaths: owner.removedPaths,
            expectedRevision: initial.revision,
            maxRounds: request.maxRounds,
            ...controls(),
          },
          request.command === "expand",
        )
      : undefined;
  const checked = candidate ? await plan(candidate) : initial;
  if (checked.kind !== "ready") {
    throw new Error("The configured expansion did not produce a complete checked plan.");
  }
  remaining();
  if (request.command === "expand") {
    if (checked.expanded === undefined) {
      throw new Error("No expanded source for the selected file.");
    }
    process.stdout.write(checked.expanded);
  }
  if (!admission.build || checked.noEmit) {
    return;
  }
  if (!checked.outDir) {
    throw new Error("A publishing project needs an outDir.");
  }
  await publishProjectOutputs(owner, {
    outDir: checked.outDir,
    mode: checked.declarationOnly ? "declarations" : "full",
    files: checked.files,
    inputs: checked.inputs,
    signal,
    revalidate: async () => {
      // A fresh nonexecuting process checks source revisions, executable
      // identities and the native output bytes without replaying builders.
      const fresh = await plan(candidate);
      if (
        fresh.kind !== "ready" ||
        checked.revision !== fresh.revision ||
        checked.files.size !== fresh.files.size ||
        [...checked.files].some(([name, value]) => fresh.files.get(name) !== value)
      ) {
        throw new Error("Project inputs or output plan changed during the build; retry.");
      }
    },
    beforeCommit: remaining,
  });
}
