/** One fresh, trusted process per explicit build. This is a lifecycle and I/O
 * boundary, not a sandbox. Only the supervisor can publish checked artifacts. */
import { type ChildProcess, execFile, fork } from "node:child_process";
import { addAbortListener } from "node:events";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { CompileResult, CompilerOptions } from "./api.ts";
import { MacroDefinitionError } from "./definition-diagnostic.ts";
import {
  type BuildSite,
  createPhaseReporter,
  DEFAULT_TIMEOUT_MS,
  isReply,
  isRun,
  type Reply,
  type Run,
  validTimeout,
  workerArguments,
} from "./worker-protocol.ts";

const workerMarker = "MPROG_BUILD_WORKER";
const cleanupMs = 5000;
const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Terminal = Exclude<Reply, { kind: "phase" }>;
function terminal(reply: Terminal): CompileResult {
  if (reply.kind === "failure") {
    if (reply.diagnostics) {
      // The child already formatted primary and related ranges against the
      // precise source snapshot it checked, including native library sources.
      throw MacroDefinitionError.fromWorker(reply.message, reply.diagnostics);
    }
    throw new Error(reply.message);
  }
  const table = (pairs: [string, string][]): Record<string, string> =>
    Object.assign(Object.create(null), Object.fromEntries(pairs));
  return { js: table(reply.js), expanded: table(reply.expanded), rounds: reply.rounds };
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

export async function runBuild(
  { entry, files, maxRounds, timeoutMs = DEFAULT_TIMEOUT_MS, signal }: CompilerOptions,
  logToStderr = false,
): Promise<CompileResult> {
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
  const request: Run = { v: 1, kind: "run", entry, files: Object.entries(files), maxRounds };
  if (!isRun(request)) {
    throw new TypeError("Expected string project sources and maxRounds between 1 and 1024");
  }
  const child = fork(new URL(import.meta.url), [], {
    execArgv: workerArguments(process.execArgv),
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
      site = msg.site;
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
  if (!isRun(message)) {
    throw new Error("Invalid build worker request");
  }
  let reply: Terminal;
  try {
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
