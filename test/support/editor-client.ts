import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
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

/** Native TS language server, not an imitation of the mapper's coordinate algorithm. */
export async function openEditor(root: string) {
  const tsc = join(
    dirname(createRequire(import.meta.url).resolve("typescript/package.json")),
    "bin",
    "tsc",
  );
  const proc = spawn(process.execPath, [tsc, "--lsp", "--stdio"], { cwd: root, stdio: "pipe" });
  const done = new Promise<void>((resolve) => proc.once("close", () => resolve()));
  const rpc = createMessageConnection(
    new StreamMessageReader(proc.stdout),
    new StreamMessageWriter(proc.stdin),
  );
  let logs = "";
  proc.stderr.setEncoding("utf8").on("data", (s) => {
    logs += s;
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
  const stop = () => {
    proc.kill();
    rpc.dispose();
  };
  try {
    await rpc.sendRequest("initialize", {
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
    });
    await rpc.sendNotification("initialized", {});
  } catch (err) {
    stop();
    throw err;
  }
  return {
    logs: () => logs,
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
      const timer = setTimeout(stop, 2000);
      timer.unref();
      try {
        await rpc.sendRequest("shutdown");
        await rpc.sendNotification("exit");
        await done;
      } finally {
        clearTimeout(timer);
        stop();
      }
    },
  };
}
