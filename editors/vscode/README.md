# TypeScript Staged Macros for VS Code

This local companion registers `.tmacro` with the native TypeScript language
server. It does **not** execute your macro definitions. No separate language
server or extension account is needed.

For the checked-in example, run `npm ci && npm run check:example` in the
repository root. Open **that root** in VS Code, then open
`examples/validator/macros.tmacro`. The example loads the local mapper from
`../..`; opening only the example folder puts the mapper outside the workspace.
For a standalone project, install the tarball there and use the package name
`mprog.ts` as in step 3.

1. Install/enable a TypeScript **7.1+** language server with the content mapper
   API (the TypeScript 7 extension is supported). The workspace package and
   language server should use compatible versions; this repository tests 7.1.2.
2. From this directory, package the extension and install it:

   ```sh
   npx --yes @vscode/vsce@3.7.1 package --no-dependencies --allow-missing-repository --skip-license
   code --install-extension typescript-staged-macros-0.1.0.vsix
   ```

   Alternatively, in VS Code use **Extensions: Install from VSIX…** and select
   the generated file. For local development, run
   `code --extensionDevelopmentPath=<absolute/path/to/editors/vscode> <project>`.
3. Install the mprog.ts package **in the project**. For a source checkout,
   run `npm ci && npm run build && npm pack`, then install the resulting
   `.tgz` in your project. In the project's **tsconfig.json**, configure the
   mapper (not inside `compilerOptions`):

   ```json
   {
     "compilerOptions": {"strict":true,"module":"esnext","moduleResolution":"bundler","noEmit":true},
     "contentMappers":[{"package":"mprog.ts","extensions":[".tmacro"]}],
     "include":["**/*.ts","**/*.tmacro"]
   }
   ```
4. Trust the workspace **only if you trust its dependencies**; configured content
   mapper packages are executable programs. Keep `js/ts.contentMappers.enabled`
   enabled. Open a `.tmacro` in the configured project and use **Ctrl+Space**
   (or **Trigger Suggest**) after a typed object and dot.

Syntax highlighting works without trust. This extension opts into configured
projects only. For a loose file without a tsconfig, semantic features will not
have your project's mapper configuration. Compiler-only semantic checks are run
by the macro CLI; the native mapper handles ordinary TypeScript diagnostics,
completions and edits within mapped regions.

In other editors using TypeScript 7's LSP server, route both TypeScript and
`.tmacro` documents to `tsc --lsp --stdio` and set the server initialization
option `runExternalCode: true` **only for trusted workspaces**. To check the
projection without evaluating a macro implementation, use
`npx tsc -p tsconfig.json --runExternalCode --noEmit`.

[TypeScript content mapper documentation](https://www.typescriptlang.org/docs/handbook/content-mappers/introduction.html)
