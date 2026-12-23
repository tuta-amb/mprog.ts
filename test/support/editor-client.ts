import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import module from "node:module";
import path, { join } from "node:path";
import url, { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node.js";

export interface Position {
  line: number;
  character: number;
}
export interface Range {
  start: Position;
  end: Position;
}
export interface Completion {
  label: string;
  textEdit?: { newText: string; range?: Range; insert?: Range; replace?: Range };
  textEditText?: string;
  insertText?: string;
  additionalTextEdits?: { range: Range; newText: string }[];
}
export interface CompletionList {
  items: Completion[];
  itemDefaults?: { editRange?: Range | { insert: Range; replace: Range } };
}
export interface EditorDiagnostic {
  code?: string | number;
  message: string;
  range: Range;
}
type Documentation = string | { kind: string; value: string };
interface Signature {
  label: string;
  documentation?: Documentation;
  parameters?: { label: string | [number, number]; documentation?: Documentation }[];
  activeParameter?: number;
}
interface SignatureHelp {
  signatures: Signature[];
  activeSignature?: number;
  activeParameter?: number;
}

// Exactly the resolver used by the pinned package's lib/tsc.js. Preserve its
// platform, realpath and ownership checks rather than guessing a binary path.
// No public locator subpath in 7.1.2; keep this dependency in the test harness.
const tsManifest = new URL(import.meta.resolve("typescript/package.json"));
const nodeModules = { fs, module, path, url };
const { default: getExePath }: { default: (modules: typeof nodeModules) => string } = await import(
  new URL("./lib/getExePath.js", tsManifest).href
);
const { version: packageVersion } = JSON.parse(fs.readFileSync(tsManifest, "utf8")) as {
  version: string;
};

function launchTypeScript() {
  // Own the real native server, not the Windows bin/tsc wrapper which uses
  // execFileSync with inherited stdio. Never make the disposable root its CWD.
  return spawn(getExePath(nodeModules), ["--lsp", "--stdio"], { stdio: "pipe", windowsHide: true });
}

// Shutdown closes native project watchers and mappers; allow the same time as
// startup for that work. Flushing exit/stopping the executable and closing
// any remaining inherited descriptors have separate, shorter bounds.
const shutdownLimits = { acknowledgementMs: 15_000, exitMs: 5000, pipeDrainMs: 5000 };

export function removeEditorFixture(root: string) {
  // After a child closes, Windows may briefly retain a filesystem handle.
  // Node retries transient removal errors only; a persistent lock still fails.
  return rm(root, {
    recursive: true,
    force: true,
    maxRetries: process.platform === "win32" ? 6 : 0,
    retryDelay: 100,
  });
}

async function within<T>(work: Promise<T>, ms: number, describe: () => string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${ms}ms waiting for ${describe()}`)),
          ms,
        );
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function terminate(proc: ChildProcessWithoutNullStreams) {
  if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  if (process.platform !== "win32") {
    proc.kill("SIGKILL");
    return;
  }
  // An unresponsive server can own a separate content-mapper process. Kill
  // the owned tree, not just the executable whose deadline was exceeded.
  const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  try {
    await promisify(execFile)(taskkill, ["/pid", String(proc.pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 5000,
    });
  } catch (error) {
    // The process may have exited normally between the liveness check and taskkill.
    if (proc.exitCode === null && proc.signalCode === null) {
      throw error;
    }
  }
}

/** Native TS language server, not an imitation of the mapper's coordinate algorithm. */
export async function openEditor(
  root: string,
  launch = launchTypeScript,
  deadlines: Partial<typeof shutdownLimits> = {},
) {
  const limits = { ...shutdownLimits, ...deadlines };
  const proc = launch();
  const start = performance.now();
  const events: string[] = [];
  const record = (event: string) =>
    events.push(`${Math.round(performance.now() - start)}ms ${event}`);
  const exited = new Promise<void>((resolve) =>
    proc.once("exit", (code, signal) => {
      record(`process exited (${signal ?? code})`);
      resolve();
    }),
  );
  // 'exit' can precede the closure of stdio inherited by another process.
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.once("close", (code, signal) => {
      record("all process pipes closed");
      resolve({ code, signal });
    });
  });
  proc.stdin.once("finish", () => record("stdin finished"));
  proc.stdout.once("end", () => record("stdout EOF"));
  proc.stderr.once("end", () => record("stderr EOF"));
  const wait = <T>(work: Promise<T>, ms: number, stage: string) =>
    within(
      work,
      ms,
      () =>
        `${stage} (pid ${proc.pid}; ${events.join(" → ") || "no milestones yet"}; last server output: ${(stderr || logs).trim().slice(-500) || "(none)"})`,
    );
  const rpc = createMessageConnection(
    new StreamMessageReader(proc.stdout),
    new StreamMessageWriter(proc.stdin),
  );
  let logs = "";
  let stderr = "";
  rpc.onClose(() => rpc.dispose()); // Reject outstanding requests on an early exit.
  proc.once("error", (error) => {
    logs += error.message + "\n";
    rpc.dispose();
  });
  proc.stderr.setEncoding("utf8").on("data", (s) => {
    stderr += s;
  });
  rpc.onRequest("workspace/configuration", (p: { items: unknown[] }) => p.items.map(() => null));
  // The fixture owns all disk edits. Deliver those events explicitly using
  // the server's registrations, not an OS watch on someone else's temp tree.
  // TS 7.1 otherwise disables watching on Linux but starts a recursive
  // in-process watcher on Windows and macOS and closes it during shutdown.
  interface Watch {
    globPattern: string; // relativePatternSupport is intentionally not advertised.
    kind?: number;
  }
  interface Registration {
    id: string;
    method: string;
    registerOptions?: { watchers?: Watch[] };
  }
  const watchMethod = "workspace/didChangeWatchedFiles";
  const watches = new Map<string, Watch[]>();
  const pendingWatches = new Map<() => boolean, () => void>();
  rpc.onRequest("client/registerCapability", (p: { registrations: Registration[] }) => {
    for (const r of p.registrations) {
      if (r.method === watchMethod) {
        watches.set(r.id, r.registerOptions?.watchers ?? []);
      }
    }
    for (const [matches, resolve] of pendingWatches) {
      if (matches()) {
        resolve();
      }
    }
    return null;
  });
  rpc.onRequest("client/unregisterCapability", (p: { unregisterations: Registration[] }) => {
    for (const r of p.unregisterations) {
      if (r.method === watchMethod) {
        watches.delete(r.id);
      }
    }
    return null;
  });
  rpc.onRequest("workspace/diagnostic/refresh", () => null);
  rpc.onNotification("window/logMessage", (p) => {
    logs += String(p.message) + "\n";
  });
  rpc.listen();
  const rootUri = pathToFileURL(root).href;
  const fail = async (reason: unknown): Promise<never> => {
    if (!proc.stdin.destroyed && !proc.stdin.writableEnded) {
      proc.stdin.end();
    }
    rpc.dispose();
    try {
      await terminate(proc);
      await wait(closed, 5000, "language-server process and pipes to close after termination");
    } catch (cleanup) {
      throw new AggregateError([reason, cleanup], "Language server failed and could not be reaped");
    }
    throw reason;
  };
  try {
    const initialized = await wait(
      rpc.sendRequest<{ serverInfo?: { name: string; version?: string } }>("initialize", {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ name: "fixture", uri: rootUri }],
        capabilities: {
          workspace: {
            configuration: true,
            workspaceFolders: true,
            didChangeWatchedFiles: { dynamicRegistration: true },
          },
          textDocument: {
            synchronization: { dynamicRegistration: true },
            diagnostic: { dynamicRegistration: true },
            signatureHelp: {
              contextSupport: true,
              signatureInformation: {
                documentationFormat: ["markdown", "plaintext"],
                parameterInformation: { labelOffsetSupport: true },
              },
            },
            completion: {
              completionItem: { insertReplaceSupport: true },
              completionList: { itemDefaults: ["editRange"] },
            },
          },
        },
        initializationOptions: { runExternalCode: true },
      }),
      15000,
      "language-server initialization",
    );
    if (
      launch === launchTypeScript &&
      (initialized.serverInfo?.name !== "typescript" ||
        initialized.serverInfo.version !== packageVersion)
    ) {
      throw new Error(
        `Expected TypeScript ${packageVersion} LSP, got ${JSON.stringify(initialized.serverInfo)}`,
      );
    }
    await rpc.sendNotification("initialized", {});
  } catch (err) {
    return await fail(err);
  }
  return {
    logs: () => logs + stderr,
    async open(uri: string, text: string, languageId = "typescript") {
      await rpc.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text },
      });
    },
    async changeOnDisk(file: string, text: string) {
      const change = 2; // Both LSP WatchKind.Change and FileChangeType.Changed.
      // Watch registration is asynchronous even after diagnostics has returned.
      // Gate the edit on the matching registration, never on a guessed delay.
      const matched = () =>
        [...watches.values()].some((group) =>
          group.some(
            (w) => ((w.kind ?? 7) & change) !== 0 && path.matchesGlob(file, w.globPattern),
          ),
        );
      if (!matched()) {
        const registered = new Promise<void>((resolve) => {
          pendingWatches.set(matched, resolve);
        });
        try {
          await wait(registered, 5000, `file-change watch registration for ${file}`);
        } finally {
          pendingWatches.delete(matched);
        }
      }
      await writeFile(file, text);
      await rpc.sendNotification(watchMethod, {
        changes: [{ uri: pathToFileURL(file).href, type: change }],
      });
    },
    async change(uri: string, text: string, version: number) {
      await rpc.sendNotification("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
    },
    async completions(uri: string, position: Position): Promise<CompletionList> {
      const r = await rpc.sendRequest<CompletionList | Completion[] | null>(
        "textDocument/completion",
        { textDocument: { uri }, position, context: { triggerKind: 1 } },
      );
      return Array.isArray(r) ? { items: r } : (r ?? { items: [] });
    },
    async definitions(uri: string, position: Position) {
      type Location = { uri: string; range: Range };
      return await rpc.sendRequest<Location[] | Location | null>("textDocument/definition", {
        textDocument: { uri },
        position,
      });
    },
    async hover(uri: string, position: Position) {
      return await rpc.sendRequest<{ contents: Documentation; range?: Range } | null>(
        "textDocument/hover",
        { textDocument: { uri }, position },
      );
    },
    async signatureHelp(uri: string, position: Position) {
      return await rpc.sendRequest<SignatureHelp | null>("textDocument/signatureHelp", {
        textDocument: { uri },
        position,
        context: { triggerKind: 1, isRetrigger: false },
      });
    },
    async diagnostics(uri: string): Promise<EditorDiagnostic[]> {
      const r = await rpc.sendRequest<{ items: EditorDiagnostic[] }>("textDocument/diagnostic", {
        textDocument: { uri },
      });
      return r.items;
    },
    async close() {
      try {
        record("shutdown requested");
        await wait(
          rpc.sendRequest("shutdown"),
          limits.acknowledgementMs,
          "shutdown acknowledgement",
        );
        record("shutdown acknowledged");
        await wait(
          (async () => {
            await rpc.sendNotification("exit");
            record("exit sent");
            rpc.end(); // Finish the final JSON-RPC frame, then send stdin EOF.
            await exited;
          })(),
          limits.exitMs,
          "language-server process exit",
        );
        const { code, signal } = await wait(
          closed,
          limits.pipeDrainMs,
          "inherited language-server stdio to close",
        );
        // The pinned TS 7.1.2 --lsp can return 1 and exactly this stderr
        // for a successful, acknowledged shutdown: its exit handler cancels
        // the server context. Don't accept this for any other process, code
        // or diagnostic, or before both protocol messages have completed.
        const nativeShutdown =
          launch === launchTypeScript &&
          packageVersion === "7.1.2" &&
          code === 1 &&
          !signal &&
          stderr.trim() === "context canceled";
        if (code !== 0 && !nativeShutdown) {
          throw new Error(`Language server exited with ${signal ?? code}: ${stderr || logs}`);
        }
      } catch (err) {
        await fail(err);
      } finally {
        rpc.dispose();
      }
    },
  };
}
