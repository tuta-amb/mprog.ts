/** Native handles, macro state, projection evidence and executable builders all
 * stay in this worker. The supervisor receives only the checked source revision. */
import { compileProject } from "./compiler.ts";
import { createConfiguredMacroRegistry } from "./configured-host.ts";
import { openConfiguredProject } from "./configured-native.ts";
import { checkedWorkerGraph } from "./configured-project.ts";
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
  const result = await compileProject({
    session,
    graph,
    prepareModule: (file) => registry.prepare(file),
    maxRounds: job.maxRounds,
    reportPhase,
  });
  return { revision, expanded: Object.entries(result.expanded), rounds: result.rounds };
}
