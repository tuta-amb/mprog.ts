/** Native handles, capture evidence and executable builders stay in this worker.
 * A map-bearing candidate carries only a projection of its final authored coordinates. */
import { compileProject } from "./compiler.ts";
import { verifyStandaloneDeclarations } from "./configured-declarations.ts";
import { createConfiguredMacroRegistry } from "./configured-host.ts";
import { openConfiguredProject, reportDiagnostics } from "./configured-native.ts";
import { checkedWorkerGraph, verifyConditionalOwners } from "./configured-project.ts";
import {
  admitConditionalImports,
  type RuntimeProof,
  verifyRuntimeImports,
} from "./configured-runtime.ts";
import { guardHostedMapRoute } from "./source-map-address.ts";
import { emitsSourceMaps, type MapProvenance } from "./source-map-provenance.ts";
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
  using session = openConfiguredProject(job.config, job.removedPaths, "author-peers");
  const { revision, graph } = checkedWorkerGraph(session, job.expectedRevision);
  if (graph.conditional.length) {
    if (
      session.base.parsedCommandLine.options.noEmit ||
      session.base.parsedCommandLine.options.emitDeclarationOnly
    ) {
      throw new Error(
        `${graph.conditional[0].ref.at}: an ordinary conditional package requires a verifiable JavaScript output plan.`,
      );
    }
    admitConditionalImports(session, graph.conditional);
  }
  using registry = createConfiguredMacroRegistry(session, graph.definitions);
  let runtimeProofs: RuntimeProof[] | undefined;
  let provenance: MapProvenance | undefined;
  const result = await compileProject({
    session,
    graph,
    prepareModule: (file) => registry.prepare(file),
    maxRounds: job.maxRounds,
    reportPhase,
    finish(p, edges, projectOrigins) {
      if (emitsSourceMaps(p.parsedCommandLine.options)) {
        provenance = projectOrigins();
      }
      if (!edges.length && !graph.conditional.length) {
        return;
      }
      if (p.parsedCommandLine.options.noEmit || p.parsedCommandLine.options.emitDeclarationOnly) {
        throw new Error(
          "Transporting a runtime dependency requires a verifiable JavaScript output plan.",
        );
      }
      guardHostedMapRoute(p);
      const emit = p.program.emitToString();
      reportDiagnostics(emit.diagnostics, p.program);
      if (emit.emitSkipped) {
        throw new Error("TypeScript skipped the runtime dependency output plan.");
      }
      const conditional = graph.conditional.length ? verifyConditionalOwners(session, p, emit) : [];
      runtimeProofs = verifyRuntimeImports(
        session,
        p,
        emit,
        [...edges, ...conditional],
        job.removedPaths,
      );
      if (graph.conditional[0]) {
        verifyStandaloneDeclarations(p, emit, job.removedPaths, graph.conditional[0].ref.at);
      }
    },
  });
  const hostExecutable = registry.observations();
  return {
    revision,
    expanded: Object.entries(result.expanded),
    rounds: result.rounds,
    ...(provenance && { provenance }),
    ...(runtimeProofs && { runtimeProofs }),
    ...((hostExecutable.files.length || hostExecutable.resolutions.length) && { hostExecutable }),
  };
}
