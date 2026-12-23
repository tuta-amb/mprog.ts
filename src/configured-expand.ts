/** Native handles, macro state, projection evidence and executable builders all
 * stay in this worker. The supervisor receives only the checked source revision. */
import { compileProject } from "./compiler.ts";
import { createConfiguredMacroRegistry } from "./configured-host.ts";
import { openConfiguredProject, reportDiagnostics } from "./configured-native.ts";
import { checkedWorkerGraph } from "./configured-project.ts";
import { type RuntimeProof, verifyRuntimeImports } from "./configured-runtime.ts";
import type { BuildSite } from "./worker-protocol.ts";

interface Job {
  readonly config: string;
  readonly removedPaths: readonly string[];
  readonly expectedRevision: string;
  readonly maxRounds?: number;
}
export async function evaluateConfigured(
  job: Job,
  reportPhase: (site: BuildSite | null) => Promise<void>,
) {
  using session = openConfiguredProject(job.config, job.removedPaths);
  const { revision, graph } = checkedWorkerGraph(session, job.expectedRevision);
  using registry = createConfiguredMacroRegistry(session, graph.definitions);
  let runtimeProofs: RuntimeProof[] | undefined;
  const result = await compileProject({
    session,
    graph,
    prepareModule: (file) => registry.prepare(file),
    maxRounds: job.maxRounds,
    reportPhase,
    finish(p, edges) {
      if (!edges.length) {
        return;
      }
      if (p.parsedCommandLine.options.noEmit || p.parsedCommandLine.options.emitDeclarationOnly) {
        throw new Error(
          "Transporting a runtime dependency requires a verifiable JavaScript output plan.",
        );
      }
      const emit = p.program.emitToString();
      reportDiagnostics(emit.diagnostics, p.program);
      if (emit.emitSkipped) {
        throw new Error("TypeScript skipped the runtime dependency output plan.");
      }
      runtimeProofs = verifyRuntimeImports(session.api, p, emit, edges, job.removedPaths);
    },
  });
  const hostExecutable = registry.observations();
  return {
    revision,
    expanded: Object.entries(result.expanded),
    rounds: result.rounds,
    ...(runtimeProofs && { runtimeProofs }),
    ...((hostExecutable.files.length || hostExecutable.resolutions.length) && { hostExecutable }),
  };
}
