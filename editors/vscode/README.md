# TypeScript Staged Macros for VS Code

**Preview:** this local companion registers `.tmacro` with the native TypeScript
language server. It does **not** execute your macro definitions. No separate
language server or extension account is needed. The native mapper and LSP have
regression fixtures, but the installed VS Code host has not yet been verified.
For a verified real-editor setup, see [Helix](../helix/README.md).

For the checked-in example, run `npm ci && npm run check:example` in the
repository root. Open **that root** in VS Code, then open
`examples/validator/macros.tmacro`. The example loads the local mapper from
`../..`; opening only the example folder puts the mapper outside the workspace.
For a standalone project, install the tarball there and use the package name
`mprog.ts` as in step 3.

1. Use VS Code **1.110.0 or later in the 1.x series** (the companion's
   [engine requirement](package.json)) and a TypeScript language server exposing
   the content mapper API. The companion tries the TypeScript 7 extension or
   the built-in TypeScript host if it exposes that API. Match the workspace SDK
   to the reference **TypeScript 7.1.2**; later versions are not yet verified.
2. From this directory, package the extension and install it:

   ```sh
   npx --yes @vscode/vsce@3.7.1 package --no-dependencies --allow-missing-repository --skip-license
   code --install-extension typescript-staged-macros-0.1.0.vsix
   ```

   Alternatively, in VS Code use **Extensions: Install from VSIX…** and select
   the generated file. For local development, run
   `code --extensionDevelopmentPath=<absolute/path/to/editors/vscode> <project>`.
3. Install mprog.ts **in the project** following the
   [new-project quickstart](../../README.md#start-a-new-project). In the project's
   **tsconfig.json**, configure the mapper (not inside `compilerOptions`). For
   editor checks without application publication, for example:

   ```json
   {
     "compilerOptions": {"strict":true,"module":"esnext","moduleResolution":"bundler","noEmit":true},
     "contentMappers":[{"package":"mprog.ts","extensions":[".tmacro"]}],
     "include":["**/*.ts","**/*.mts","**/*.cts","**/*.tsx","**/*.tmacro"]
   }
   ```

   If your application uses JSX, retain its compatible native `jsx` option.
4. Trust the workspace **only if you trust its dependencies**; configured content
   mapper packages are executable programs. Keep `js/ts.contentMappers.enabled`
   enabled. Open a `.tmacro` in the configured project and use **Ctrl+Space**
   (or **Trigger Suggest**) after a typed object and dot.

Stock TypeScript auto-import may omit `with { type: "macro" }`; add it when
intending a macro call and leave ordinary runtime imports unmarked
(`mprog check` diagnoses unmarked compile-only dependencies).

Syntax highlighting works without trust. This extension opts into configured
projects only. For a loose file without a tsconfig, semantic features will not
have your project's mapper configuration. Compiler-only semantic checks are run
by the macro CLI; the native mapper handles ordinary TypeScript diagnostics,
completions and edits within mapped regions.

In other editors using TypeScript 7's LSP server, route both TypeScript and
`.tmacro` documents to `tsc --lsp --stdio` and set the server initialization
option `runExternalCode: true` **only for trusted workspaces**. To check the
projection without evaluating a macro implementation, use
`npm exec --offline -- tsc -p tsconfig.json --runExternalCode --noEmit`.

[TypeScript content mapper documentation](https://www.typescriptlang.org/docs/handbook/content-mappers/introduction.html)
