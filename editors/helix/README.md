# Helix

Open a `.tmacro` as TypeScript. Helix uses its bundled TypeScript and TSX grammars
and the project's **TypeScript 7.1.2 language server** for the macro definition
and its `.ts` or `.tsx` caller. There is no Helix plugin or second language
server to install.

## Try the validator

1. `cd` to the **repository root**, not `examples/validator` or its parent. Run
   `npm ci` and `npm run build`. The [example config](../../examples/validator/tsconfig.json)
   loads the compiled mapper from `../..`, which must be inside the workspace.
2. Review [languages.toml](languages.toml). **Only for a workspace and dependencies
   you trust**, copy it to `.helix/languages.toml` under that root (create the
   directory if needed). If you already have that file, merge these tables;
   keep your extra file types and any complementary servers. Don't run two
   TypeScript servers for the same files. Don't put this preset in your global
   Helix configuration: `runExternalCode = true` lets TypeScript execute the
   mapper packages configured by the project. The mprog mapper reads source; it
   does **not** execute the macro module or its dependencies.
3. From that same root, run `hx examples/validator/main.ts` in PowerShell or a
   Unix shell. If your Helix build prompts for workspace trust, grant it only
   after review, then reopen Helix. Older releases load the local file directly:
   copying it is the opt-in. To remove the opt-in, remove the added settings and
   restart the editor.
4. Put the cursor on `makeValidatorArr` in the call and press `gd`. It should
   land on the declaration in [macros.tmacro](../../examples/validator/macros.tmacro),
   not on generated TypeScript. In `target.fields`, delete `elds`, enter insert
   mode after `target.fi`, and press `Ctrl-x` for completion. Select `fields` with
   `Tab`, then press `Enter`. No build or macro evaluation is required after an edit.

Stock TypeScript auto-import may omit `with { type: "macro" }`; add it when
intending a macro call and leave ordinary runtime imports unmarked
(`mprog check` diagnoses unmarked compile-only dependencies).

`hx --health typescript` and `hx --health tsx` should list `mprog-typescript`
resolving to `node`, plus their working Tree-sitter parser and highlight
queries. That's not proof of a running mapper: use `gd` above to check it end to end. If it fails, run
`node node_modules/typescript/bin/tsc --version` from the root (expect `7.1.2`)
and inspect `:log-open` in Helix.

## Diagnostics and formatting

- **Helix 25.07.1 release:** native completion and go-to-definition work. That
  client doesn't *request* source diagnostics from TypeScript 7, so a missing
  squiggle isn't a clean type-check. Save, then run the following from the root:

  ```sh
  node node_modules/typescript/bin/tsc -p examples/validator/tsconfig.json --runExternalCode --noEmit
  ```

  In your own project use `-p tsconfig.json`. This checks the saved source with
  the trusted mapper, not macro expansion. The macro CLI's `check` command, in
  contrast, **does** run builders.
- **Helix with pull diagnostics:** the same configuration supports live errors.
  On [upstream revision `ffcec2ed`](https://github.com/helix-editor/helix/commit/ffcec2edeb996a0169ca50e5d3e707cf1a1fb4b4),
  a real Helix session showed the missing-property error at the edited token in
  a quote and cleared it after accepting the correction. You don't need a
  development build for completion or navigation.
- Highlighting uses normal TypeScript queries; it doesn't invent a second
  grammar for `quote` or splice delimiters. The preset turns **format-on-save
  off** for this workspace's TypeScript language (including ordinary `.ts`).
  You can still format normal TypeScript explicitly. Don't `:format` `.tmacro`:
  a TypeScript formatter isn't a formatter for macro syntax.

## Another project

From a source checkout run `npm ci`, then `npm pack`. The second command builds
the package and prints the tarball name. In your own workspace, install that
file and the matching TypeScript version (adjust the path):

```sh
npm install --save-dev --save-exact typescript@7.1.2 "../mprog.ts/mprog.ts-0.1.0.tgz"
```

Copy or merge `node_modules/mprog.ts/editors/helix/languages.toml` into that
workspace's `.helix/languages.toml`, following the same trust step. For a new
ES module project, set `"type": "module"` in `package.json`. The following
configuration is for editor checks only: `noEmit: true` also prevents
`mprog build` from writing application output. For a buildable project, use
the [new-project quickstart](../../README.md#start-a-new-project) instead.

```json
{
  "compilerOptions": { "strict": true, "target": "es2023", "module": "nodenext", "noEmit": true },
  "contentMappers": [{ "package": "mprog.ts", "extensions": [".tmacro"] }],
  "include": ["**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx", "**/*.tmacro"]
}
```

In an existing project, keep your compatible module settings and other include
globs; add `contentMappers` at the **top level** of `tsconfig.json`.

The preset extends the existing `typescript` language, preserving its `.ts`,
`.mts` and `.cts` file types, Tree-sitter queries and TypeScript language ID.
It also routes Helix's existing `tsx` language to that same server, preserving
the TSX grammar, JSX language ID and ordinary TSX formatting settings. Keep your
project's native JSX compiler option and include `.tsx` files if you use them;
JSX is supported in application callers, not inside `.tmacro` definitions.
It starts `node` directly in the project root; no shell, downloads via `npx`
or global `tsc` needed. See [Helix's language configuration](https://docs.helix-editor.com/languages.html)
for the workspace settings.

To run the real-terminal regression from a **source checkout** on Linux, put
Helix 25.07.1 with its runtime on `PATH`, run `npm run build`, then
`python3 test/helix/smoke.py` (Python 3.11+). CI pins the release and verifies
the upstream archive checksum.
