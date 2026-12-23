/** One fresh, trusted process per explicit build. This is a lifecycle and I/O
 * boundary, not a sandbox. Only the supervisor can publish checked artifacts. */
import { type ChildProcess, execFile, fork } from "node:child_process";
import { addAbortListener } from "node:events";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { CompileResult, CompilerOptions } from "./api.ts";
import type { ConfiguredPlan, ExpansionNeeded } from "./configured-project.ts";
import { MacroDefinitionError } from "./definition-diagnostic.ts";
import {
  type BuildSite,
  type ConfiguredDiscoveryRun,
  type ConfiguredPlanRun,
  type ConfiguredRun,
  createPhaseReporter,
  DEFAULT_TIMEOUT_MS,
  isReply,
  isRequest,
  matchesConfiguredPlan,
  type Reply,
  type Request,
  type Run,
  validTimeout,
  workerArguments,
} from "./worker-protocol.ts";

const workerMarker = "MPROG_BUILD_WORKER";
const cleanupMs = 5000;
const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Terminal = Exclude<Reply, { kind: "phase" }>;
type ClosedResult = Extract<Terminal, { kind: "result" }>;
type ConfiguredResult = Extract<Terminal, { kind: "configured-result" }>;
type PlanResult = Extract<Terminal, { kind: "configured-plan" }>;
type DiscoveryResult = Extract<Terminal, { kind: "configured-discovery" }>;
type BuildResult = ClosedResult | ConfiguredResult | PlanResult | DiscoveryResult;
const resultKind: Record<Request["kind"], BuildResult["kind"]> = {
  run: "result",
  "run-configured": "configured-result",
  "plan-configured": "configured-plan",
  "discover-configured": "configured-discovery",
};
const invalidRequest: Record<Request["kind"], string> = {
  run: "Expected string project sources and maxRounds between 1 and 1024",
  "run-configured":
    "Expected an absolute configured project, unique owned paths, a revision and maxRounds between 1 and 1024",
  "plan-configured":
    "Expected a selected configured project, unique owned paths and an optional checked source candidate",
  "discover-configured": "Expected an absolute source file for native default-project discovery",
};

function terminal(reply: Terminal): BuildResult {
  if (reply.kind === "failure") {
    if (reply.diagnostics) {
      // The child already formatted primary and related ranges against the
      // precise source snapshot it checked, including native library sources.
      throw MacroDefinitionError.fromWorker(reply.message, reply.diagnostics);
    }
    throw new Error(reply.message);
  }
  return reply;
}

async function terminateTree(child: ChildProcess) {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
    throw new Error("Cannot confirm an owned build-worker PID");
  }
  if (process.platform !== "win32") {
    // detached:true created this group; never address the caller's group.
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        throw error;
      }
    }
    return;
  }
  try {
    const root = process.env.SystemRoot;
    if (!root || !isAbsolute(root)) {
      throw new Error("Cannot locate Windows SystemRoot for worker cleanup");
    }
    await promisify(execFile)(
      join(root, "System32", "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { timeout: 3000, windowsHide: true },
    );
  } catch (error) {
    // Still stop the owned direct worker on a broken Windows installation.
    // Do not present this fallback as successful process-tree cleanup.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    throw error;
  }
}

type WorkerControls = Pick<CompilerOptions, "timeoutMs" | "signal">;

export async function runBuild(
  { entry, files, maxRounds, ...controls }: CompilerOptions,
  logToStderr = false,
): Promise<CompileResult> {
  const reply = await supervise(
    { v: 1, kind: "run", entry, files: Object.entries(files), maxRounds },
    controls,
    logToStderr,
  );
  const table = (pairs: [string, string][]): Record<string, string> =>
    Object.assign(Object.create(null), Object.fromEntries(pairs));
  return { js: table(reply.js), expanded: table(reply.expanded), rounds: reply.rounds };
}

/** Private configured entry, not part of the installed package's public API.
 * Return checked source bytes only; the supervisor owns native emit and publication. */
export async function runConfiguredBuild(
  {
    config,
    removedPaths,
    expectedRevision,
    maxRounds,
    ...controls
  }: Omit<ConfiguredRun, "v" | "kind"> & WorkerControls,
  logToStderr = false,
) {
  const reply = await supervise(
    { v: 1, kind: "run-configured", config, removedPaths, expectedRevision, maxRounds },
    controls,
    logToStderr,
  );
  return {
    revision: reply.revision,
    expanded: reply.expanded,
    rounds: reply.rounds,
    runtimeProofs: reply.runtimeProofs,
    hostExecutable: reply.hostExecutable,
  };
}

/** A native planning operation never initializes a macro module. Run it with
 * the same bounded lifecycle as expansion because a native compiler or mapper
 * can block the caller's event loop while creating a checked project view. */
export async function runConfiguredPlan({
  config,
  removedPaths,
  entry,
  build,
  candidate,
  ...controls
}: Omit<ConfiguredPlanRun, "v" | "kind"> & WorkerControls): Promise<
  ConfiguredPlan | ExpansionNeeded
> {
  const { plan } = await supervise(
    {
      v: 1,
      kind: "plan-configured",
      config,
      removedPaths,
      entry,
      build,
      candidate: candidate && {
        revision: candidate.revision,
        expanded: candidate.expanded,
        runtimeProofs: candidate.runtimeProofs,
        hostExecutable: candidate.hostExecutable,
      },
    },
    controls,
    true,
  );
  const inputs = new Set(plan.inputs);
  if (plan.kind === "expansion") {
    return { ...plan, inputs, outDir: plan.outDir };
  }
  return {
    ...plan,
    inputs,
    outDir: plan.outDir,
    expanded: plan.expanded,
    files: new Map(plan.files),
  };
}

/** Ask the stock native project service to resolve this lexical file's default
 * configured project before the supervisor reads its ownership record. */
export async function discoverConfiguredProject(
  entry: string,
  controls: WorkerControls = {},
): Promise<string> {
  const reply = await supervise({ v: 1, kind: "discover-configured", entry }, controls, true);
  return reply.config;
}

function supervise(
  request: Run,
  controls: WorkerControls,
  logToStderr: boolean,
): Promise<ClosedResult>;
function supervise(
  request: ConfiguredRun,
  controls: WorkerControls,
  logToStderr: boolean,
): Promise<ConfiguredResult>;
function supervise(
  request: ConfiguredPlanRun,
  controls: WorkerControls,
  logToStderr: boolean,
): Promise<PlanResult>;
function supervise(
  request: ConfiguredDiscoveryRun,
  controls: WorkerControls,
  logToStderr: boolean,
): Promise<DiscoveryResult>;
async function supervise(
  request: Request,
  { timeoutMs = DEFAULT_TIMEOUT_MS, signal }: WorkerControls,
  logToStderr: boolean,
): Promise<BuildResult> {
  const kind = request.kind;
  const configured = kind === "run-configured" || kind === "plan-configured";
  const entry = "config" in request ? request.config : request.entry;
  const expected = resultKind[kind];
  if (process.env[workerMarker] === "1") {
    throw new Error(
      "Nested explicit builds are not supported inside a macro worker; compose the builders directly.",
    );
  }
  if (!validTimeout(timeoutMs)) {
    throw new RangeError("timeoutMs must be an integer between 1 and 2147483647");
  }
  if (
    signal !== undefined &&
    (typeof signal?.addEventListener !== "function" ||
      typeof signal.removeEventListener !== "function")
  ) {
    throw new TypeError("signal must support abort listener registration and removal");
  }
  if (signal?.aborted) {
    throw new Error(`${entry}: build aborted before starting`);
  }
  const deadline = performance.now() + timeoutMs;
  if (!isRequest(request)) {
    throw new TypeError(invalidRequest[kind]);
  }
  const child = fork(new URL(import.meta.url), [], {
    execArgv: workerArguments(process.execArgv, configured),
    env: { ...process.env, [workerMarker]: "1" },
    detached: process.platform !== "win32",
    stdio: ["ignore", logToStderr ? 2 : 1, 2, "ipc"],
    serialization: "json",
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((ok) =>
    child.once("close", (code, sig) => ok({ code, signal: sig })),
  );
  let wake!: () => void;
  const interrupted = new Promise<void>((ok) => {
    wake = ok;
  });
  let failure: Error | undefined;
  let cleanup: Promise<unknown> | undefined;
  function stop(error: Error) {
    if (failure) {
      return;
    }
    failure = error;
    // Start OS cancellation immediately. Always observe any taskkill error,
    // even if the direct child has already emitted its close event.
    cleanup = terminateTree(child).then(
      () => undefined,
      (e: unknown) => e,
    );
    wake();
  }
  child.on("error", stop);
  let site: BuildSite | null = null;
  let reply: Terminal | undefined;
  const where = () =>
    site ? `${site.file}:${site.line}:${site.column} (last observed: ${site.macro})` : entry;
  const abort = () => stop(new Error(`${where()}: build aborted`));
  const timeout = () => stop(new Error(`${where()}: build timed out after ${timeoutMs} ms`));
  const timer = setTimeout(timeout, Math.max(1, Math.ceil(deadline - performance.now())));
  child.on("message", (msg: unknown) => {
    if (failure) {
      return;
    }
    if (reply || !isReply(msg)) {
      stop(new Error(`${where()}: invalid or duplicate build worker reply`));
      return;
    }
    if (msg.kind === "phase") {
      if (request.kind === "plan-configured" || request.kind === "discover-configured") {
        stop(new Error(`${where()}: invalid macro progress from a nonexecuting project worker`));
      } else {
        site = msg.site;
      }
    } else if (msg.kind !== "failure" && msg.kind !== expected) {
      stop(new Error(`${where()}: invalid build worker result profile`));
    } else if (
      msg.kind === "configured-discovery" &&
      request.kind === "discover-configured" &&
      msg.entry !== request.entry
    ) {
      stop(new Error(`${where()}: configured discovery returned a different source file`));
    } else if (
      msg.kind === "configured-plan" &&
      request.kind === "plan-configured" &&
      !matchesConfiguredPlan(request, msg.plan)
    ) {
      stop(new Error(`${where()}: configured planner returned a different or incomplete plan`));
    } else if (
      msg.kind === "configured-result" &&
      request.kind === "run-configured" &&
      msg.revision !== request.expectedRevision
    ) {
      stop(new Error(`${where()}: configured build worker returned a different project revision`));
    } else {
      reply = msg;
    }
  });
  child.once("disconnect", () => {
    // A worker may disconnect while user code is still running. Without a
    // terminal frame there is no longer a path to a checked result.
    if (!reply) {
      stop(new Error(`${where()}: build worker disconnected without a result`));
    }
  });
  let subscription: Disposable | undefined;
  try {
    try {
      if (signal) {
        // Node's one-shot listener survives stopImmediatePropagation. It only
        // uses our public signal's methods; keep Node's wider type private.
        subscription = addAbortListener(signal as AbortSignal, abort);
      }
      if (signal?.aborted) {
        abort();
      }
      if (performance.now() >= deadline) {
        timeout();
      }
      if (!failure) {
        child.send(request, (error) => {
          if (error) {
            stop(error);
          }
        });
      }
    } catch (error) {
      // Even a structurally valid caller-owned signal may throw while adding
      // a listener. Never strand an already-forked worker awaiting its input.
      stop(new Error(`Cannot start build worker: ${text(error)}`, { cause: error }));
    }
    const status = await Promise.race([interrupted, closed]);
    // Recheck the caller's state at acceptance: a structural adapter may
    // expose cancellation before delivering its event, and timers may be late.
    if (!failure && signal?.aborted) {
      abort();
    }
    if (!failure && performance.now() >= deadline) {
      timeout();
    }
    if (failure) {
      let cleanupTimer: NodeJS.Timeout | undefined;
      try {
        const [error] = await Promise.race([
          Promise.all([cleanup, closed]),
          new Promise<never>((_ok, fail) => {
            cleanupTimer = setTimeout(
              () => fail(new Error("worker close was not confirmed")),
              cleanupMs,
            );
          }),
        ]);
        if (error) {
          throw error;
        }
      } catch (error) {
        child.channel?.unref();
        child.unref();
        throw new Error(`${text(failure)}; worker tree cleanup failed: ${text(error)}`, {
          cause: failure,
        });
      } finally {
        clearTimeout(cleanupTimer);
      }
      throw failure;
    }
    if (status?.code !== 0 || !reply) {
      throw new Error(
        `${where()}: build worker closed without a valid result (exit ${status?.signal ?? status?.code ?? "unknown"})`,
      );
    }
    return terminal(reply);
  } finally {
    clearTimeout(timer);
    if (subscription) {
      subscription[Symbol.dispose]();
    } else {
      // A structural implementation may have registered *and then* thrown.
      signal?.removeEventListener("abort", abort);
    }
  }
}

function send(message: Reply): Promise<void> {
  return new Promise((ok, fail) => {
    if (!process.send) {
      fail(new Error("Build worker has no IPC channel"));
      return;
    }
    process.send(message, (error) => (error ? fail(error) : ok()));
  });
}
async function execute(message: unknown) {
  if (!isRequest(message)) {
    throw new Error("Invalid build worker request");
  }
  let reply: Terminal;
  try {
    if (message.kind === "discover-configured") {
      const entry = message.entry;
      if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`${entry}: source file does not exist.`);
      }
      // This is the same default-project mechanism the native editor uses. A
      // nearer excluding config can lead to an inferred project even when a
      // distant explicit project includes the file; don't guess a parent.
      const { API } = await import("typescript/sync");
      using api = new API({ runExternalCode: true });
      using snapshot = api.createSnapshot({ openFiles: [entry], ensurePrograms: true });
      const selected = snapshot.getDefaultProjectForFile(entry);
      if (!selected?.configFileName || !selected.program.getSourceFile(entry)) {
        throw new Error(
          `${entry}: no native configured default project. Specify -p <config> or --root <directory> for closed input.`,
        );
      }
      reply = { v: 1, kind: "configured-discovery", entry, config: selected.configFileName };
    } else if (message.kind === "plan-configured") {
      const { planConfigured } = await import("./configured-project.ts");
      const plan = planConfigured(
        {
          config: message.config,
          removedPaths: message.removedPaths,
          entry: message.entry,
          build: message.build,
        },
        message.candidate,
      );
      // This fresh process has its own native ESM resolver cache. Do not open
      // another subprocess or execute the candidate to recheck runtime links.
      if (message.candidate?.runtimeProofs?.length) {
        const { verifyRuntimeProof } = await import("./configured-runtime.ts");
        for (const proof of message.candidate.runtimeProofs) {
          verifyRuntimeProof(proof);
        }
      }
      if (message.candidate?.hostExecutable) {
        const { verifyHostObservations } = await import("./configured-host-loader.ts");
        verifyHostObservations(message.candidate.hostExecutable);
      }
      reply = {
        v: 1,
        kind: "configured-plan",
        plan:
          plan.kind === "ready"
            ? { ...plan, inputs: [...plan.inputs], files: [...plan.files] }
            : { ...plan, inputs: [...plan.inputs] },
      };
    } else if (message.kind === "run-configured") {
      const { evaluateConfigured } = await import("./configured-expand.ts");
      const reportPhase = createPhaseReporter((site) => send({ v: 1, kind: "phase", site }));
      const result: Omit<ConfiguredResult, "v" | "kind" | "expanded"> & {
        readonly expanded: readonly (readonly [string, string])[];
      } = await evaluateConfigured(
        {
          config: message.config,
          removedPaths: message.removedPaths,
          expectedRevision: message.expectedRevision,
          maxRounds: message.maxRounds,
        },
        reportPhase,
      );
      reply = {
        v: 1,
        kind: "configured-result",
        revision: result.revision,
        expanded: result.expanded.map(([file, text]) => [file, text]),
        rounds: result.rounds,
        runtimeProofs: result.runtimeProofs,
        hostExecutable: result.hostExecutable,
      };
    } else {
      const { compileProject } = await import("./compiler.ts");
      const reportPhase = createPhaseReporter((site) => send({ v: 1, kind: "phase", site }));
      const result = await compileProject({
        entry: message.entry,
        files: Object.fromEntries(message.files),
        maxRounds: message.maxRounds,
        reportPhase,
      });
      reply = {
        v: 1,
        kind: "result",
        js: Object.entries(result.js),
        expanded: Object.entries(result.expanded),
        rounds: result.rounds,
      };
    }
  } catch (error) {
    reply = {
      v: 1,
      kind: "failure",
      message: text(error),
      diagnostics: error instanceof MacroDefinitionError ? error.diagnostics : undefined,
    };
  }
  // stdout/stderr on pipes can be asynchronous. Fence the worker's own writes
  // before exit; never wait for a forgotten builder interval to expire.
  await Promise.all(
    [process.stdout, process.stderr].map(
      (s) => new Promise<void>((ok, fail) => s.write("", (error) => (error ? fail(error) : ok()))),
    ),
  );
  await send(reply);
  process.disconnect?.();
}

// Fork this same module URL: it is .ts in the checkout and .js in the tarball.
// Importing the API from a parent that itself has IPC does not enter worker mode.
if (import.meta.main && process.send && process.env[workerMarker] === "1") {
  process.once("message", (message: unknown) => {
    execute(message).then(
      () => process.exit(),
      () => process.exit(1),
    );
  });
}
