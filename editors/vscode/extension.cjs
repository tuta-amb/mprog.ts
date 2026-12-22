"use strict";
const vscode = require("vscode");

exports.activate = async (context) => {
  // No evaluation, module resolution, or processes from the workspace here.
  // The trusted native TypeScript host manages project discovery and the mapper.
  const enable = async () => {
    if (!vscode.workspace.isTrusted) {
      return;
    }
    for (const id of ["TypeScriptTeam.native-preview", "vscode.typescript-language-features"]) {
      const extension = vscode.extensions.getExtension(id);
      if (!extension) {
        continue;
      }
      const api = await extension.activate();
      if (typeof api?.registerContentMappers !== "function") {
        continue;
      }
      context.subscriptions.push(
        api.registerContentMappers(context.extension.id, [{ extensions: [".tmacro"] }]),
      );
      return;
    }
    void vscode.window.showWarningMessage(
      "TypeScript Staged Macros needs a TypeScript 7.1+ language server with content mapper support. Activate the TypeScript 7 extension, then reload this window.",
    );
  };
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(enable));
  await enable();
};
