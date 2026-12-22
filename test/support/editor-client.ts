import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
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

function launchTypeScript() {
  const tsc = join(
    dirname(createRequire(import.meta.url).resolve("typescript/package.json")),
    "bin",
    "tsc",
  );
  // Workspace selection comes from initialize. Don't make its disposable root
  // the inherited process working directory (a directory lock on Windows).
  return spawn(process.execPath, [tsc, "--lsp", "--stdio"], { stdio: "pipe", windowsHide: true });
}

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

async function within<T>(work: Promise<T>, ms: number, description: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), ms);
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
  // On Windows bin/tsc is a Node wrapper around a separate native server.
  // Killing the wrapper alone doesn't stop the server or its content mapper.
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
export async function openEditor(root: string, launch = launchTypeScript) {
  const proc = launch();
  // 'exit' can precede the closure of stdio inherited by another process.
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    proc.once("close", (code, signal) => resolve({ code, signal })),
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
  rpc.onRequest("client/registerCapability", () => null);
  rpc.onRequest("client/unregisterCapability", () => null);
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
      await within(closed, 5000, "language-server process and pipes to close");
    } catch (cleanup) {
      throw new AggregateError([reason, cleanup], "Language server failed and could not be reaped");
    }
    throw reason;
  };
  try {
    await within(
      rpc.sendRequest("initialize", {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ name: "fixture", uri: rootUri }],
        capabilities: {
          workspace: { configuration: true, workspaceFolders: true },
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
        await within(
          (async () => {
            await rpc.sendRequest("shutdown");
            await rpc.sendNotification("exit");
            rpc.end(); // Finish the final JSON-RPC frame, then send stdin EOF.
            const { code, signal } = await closed;
            // The pinned TS 7.1.2 --lsp can return 1 and exactly this stderr
            // for a successful, acknowledged shutdown: its exit handler cancels
            // the server context. Don't accept this for any other process, code
            // or diagnostic, or before both protocol messages have completed.
            const nativeShutdown =
              launch === launchTypeScript &&
              code === 1 &&
              !signal &&
              stderr.trim() === "context canceled";
            if (code !== 0 && !nativeShutdown) {
              throw new Error(`Language server exited with ${signal ?? code}: ${stderr || logs}`);
            }
          })(),
          5000,
          "language-server shutdown",
        );
      } catch (err) {
        await fail(err);
      } finally {
        rpc.dispose();
      }
    },
  };
}
