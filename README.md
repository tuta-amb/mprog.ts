# mprog.ts

Write TypeScript at build time to produce TypeScript for runtime. A **quote** builds a piece of syntax; a **splice** fills a hole in it. TypeScript still checks the ordinary code on both sides.

```ts
// math.tmacro (build time)
import type { Quote } from "mprog.ts/meta";

export function plusOne(n: number): Quote<number> {
  return quote { ~{n + 1} };
}
```

```ts
// app.ts (application)
import { plusOne } from "./math.tmacro" with { type: "macro" };

export const answer = plusOne(41); // emits the number 42, not a runtime macro call
```

**Status:** the [language contract](docs/SPEC.md) is ratified, not a release announcement. The compiler, validator example and native editor fixtures are under development. See the [acceptance gates](docs/design/quality-gates.md) for the difference between a working example and a supported feature. This repository does not imply an npm package or VS Code Marketplace release.

## Run it from a checkout

Use Node **24.24.0** (also in `.node-version`) and **npm 11.21.3**. `npm ci` installs the pinned **TypeScript 7.1.2** native compiler and its API; no global TypeScript, custom compiler fork or floating nightly is needed.

```sh
npm ci
npm run demo
# Bob, John, Alice
```

The [example builder](examples/validator/macros.tmacro) inspects a type and emits a validator. The [application](examples/validator/main.ts) imports it as a macro. Its explicit assertion-function annotation matters: stock TypeScript reports TS2775 when calling an assertion function stored in an inferred `const`. The driver can promote a simple, reifiable `const` in its checked build, but it cannot rewrite an ordinary `.ts` editor buffer. To see what the driver produces, run:

```sh
npm run build
node dist/cli.js expand examples/validator/main.ts
```

`expand` prints only checked TypeScript to stdout. Macro logs, including direct writes to stdout, go to stderr; a failed expansion prints no source. `check` validates without writing application output. `build` respects `noEmit` and `emitDeclarationOnly`; otherwise it publishes the native project output. **All three commands may execute trusted macro code.** The separate TypeScript editor mapper reads and projects source without invoking builders.

Each expansion runs in one fresh, noninteractive Node process. Configured native planning and publication checks use separate processes and never rerun builders. Stop a CLI build with Ctrl+C, set a whole-build deadline with `--timeout-ms 30000`, or pass `{ signal, timeoutMs }` to `compileProject`. The default deadline is 120 seconds; cancellation before publication leaves the last good outputs untouched. A deadline error identifies the last observed enclosing macro call when available, not necessarily the deepest active function.

This is not a sandbox. Macros have the build user's permissions and must finish their own external tools before returning. A deliberately detached or unjoined process can outlive its builder and keep a captured log stream open. Compose builders directly rather than starting a second explicit build inside one. Workers inherit `NODE_OPTIONS` and preserve explicit Node `--conditions`/`-C` labels, along with the switches controlling the built-in `node-addons` and `module-sync` conditions. Launcher eval, debugger and loader arguments are not replayed. Node configuration files are not supported for worker launches.

## Start a new project

After `npm ci` in this checkout, run `npm pack` to build a local tarball.
Create a separate workspace with a `package.json`:

```json
{ "name": "macro-app", "private": true, "type": "module" }
```

From that workspace, install the tarball and the reference TypeScript version
(adjust the path to your checkout):

```sh
npm install --save-dev --save-exact typescript@7.1.2 "../mprog.ts/mprog.ts-0.1.0.tgz"
```

Copy `math.tmacro` and `app.ts` from the opening example and add `tsconfig.json`:

```json
{
  "compilerOptions": {
    "strict": true,
    "target": "es2023",
    "module": "nodenext",
    "rootDir": ".",
    "outDir": "dist",
    "types": []
  },
  "contentMappers": [{ "package": "mprog.ts", "extensions": [".tmacro"] }],
  "include": ["*.ts", "*.tmacro"]
}
```

Check, build and run the application:

```sh
npm exec --offline -- mprog check -p .
npm exec --offline -- mprog build -p .
node --input-type=module -e "import { answer } from './dist/app.js'; console.log(answer);"
# 42
```

Node hosts the macro compiler; it is not a required runtime for emitted code.
mprog adds no runtime library or Node/Bun-specific globals. Runtime requirements
come from the ordinary code and dependencies you generate, and your TypeScript
target. The transported runtime imports described below have a Node ESM
verification profile, not a blanket guarantee for every runtime or bundler.

## Choose a project

Here `mprog` denotes the installed project-local CLI: use
`npm exec --offline -- mprog ...` or put it in an npm script. From this
repository's checkout, use `node dist/cli.js ...` after `npm run build`.

`mprog check -p ./tsconfig.json` checks **all** configured roots. `mprog build -p .` also publishes the application to `compilerOptions.outDir`. For `mprog expand src/app.ts` (or `build` / `check` with a source path), TypeScript selects the file’s default project, as in the editor. An inferred or excluded file is not silently compiled with another project’s settings. Choose a config explicitly, or use `mprog build standalone.ts --root .` for the closed-input profile. Only that profile accepts a CLI `--out-dir`. The in-memory `compileProject({ entry, files })` API stays closed.

For an existing workspace, add the `contentMappers` setting shown above at
the top level of your `tsconfig.json`, retaining your compatible native options
and include globs.

Use a dedicated output directory inside the config’s directory, with no dot-prefixed path components below it. A successful build records ownership in `.mprog/` beside the config and `.mprog-owner` under the output root. Later builds retire only their own unchanged products. Keep both records with local build outputs, and don’t write unrelated source into that directory. This profile checks one leaf project; `noCheck`, project references, composite/incremental builds currently give diagnostics rather than partial output. The [native source-map design](docs/design/source-maps.md) covers transformed publications; validation-only builds and expansion still work with map options, and declaration-only builds ignore JavaScript map options. Ordinary TypeScript source maps pass through unchanged. See [native project design and limits](docs/design/native-project.md) for graph and runtime-link constraints.

When a publishing build involves macros, its emitted declarations must also work for
an ordinary TypeScript consumer, without the mapper or author-only `paths`. Prefer a
real exported package subpath or a relative import that reaches the emitted declaration.
Each emitted external module is checked on its own, including helpers behind a
barrel. Link global declarations it needs through a side-effect import or a
preserved reference. Standalone global scripts are checked as an explicit bundle.
Public types that use a global or an ambient module must keep the same physical
declarations downstream. For example, a custom `typeRoots` directory can supply
a different definition of a global than the consumer’s `@types` package. A changed
supplier or unresolved public type stops publication and leaves the old outputs
untouched. A completely macro-free project retains native TypeScript emission.

### Ordinary packages stay ordinary

Only `with { type: "macro" }` asks mprog to expand a call. A package can expose a
`.tmacro` signature to TypeScript and a different, ordinary JavaScript file to Node:

```json
{ "exports": { ".": { "types": "./signature.tmacro", "import": "./runtime.js" } } }
```

`import { make } from "that-package"` stays a runtime import. mprog does not run the
builder or the JavaScript module to check it. It verifies the **named ESM export**
from the actual output location, checks that TypeScript and Node selected the same
physical package under matching custom conditions, and checks emitted declarations
in a fresh TypeScript consumer without the mapper. The package remains responsible
for describing its JavaScript accurately, as with an ordinary `.d.ts`.

For this check and for imports carried by a quote, the executable can use a
local export list such as `export { implementation as make }`. String export
names work too. The JavaScript module must define the binding itself. Runtime
transport doesn't yet follow `export { value } from "./other.js"`, `export *`,
or an imported binding forwarded through a local export list. Use a public
entry that defines the value instead.

This profile currently needs a native JavaScript output plan and an explicit ESM
format (`.mjs` or a module package). With `noEmit` or `emitDeclarationOnly`, it
reports the unverified link rather than using an old build. Unmarked re-exports, namespace/default
imports and type-only uses of a mapped signature are not yet supported. Ordinary
TypeScript imports from regular packages are unaffected. A runtime dependency carried
by a quote is checked under the same Node conditions as the build; use that profile
when launching the emitted application. This includes a local function whose inferred
return type depends on a package edition: a stable relative output path alone does
not prove that type. Discarded quoted imports do not impose a
runtime dependency. Node can enable built-in conditions such as `node-addons` or
`module-sync` that TypeScript hasn't selected. If they choose a different
declaration for a value you use, set the matching TypeScript `customConditions`
or launch Node with that condition disabled. Unrelated package exports do not
need to agree.

## Choose what runs when

A plain macro parameter, like `n: number` above, asks for constant data. The driver
won’t run an application function to obtain it. A `Quote<T>` parameter asks for the
caller’s typed, unevaluated expression instead:

```ts
export function twice(x: Quote<number>): Quote<number> {
  return quote { ~{x} + ~{x} };
}
```

Calling `twice(next())` runs `next` **twice in the application**, never during
the build. To evaluate it once, bind it once in the generated code:
`quote { ((v: number) => v + v)(~{x}) }`. The [executable demand
examples](https://github.com/tuta-amb/mprog.ts/blob/main/test/conformance/demand.test.ts) also cover dropping an operand and
forcing a nested macro for constant data.

Independent files expand in project-relative path order (UTF-16 code units),
then in source order within each file. TypeScript suppression comments still
apply to ordinary application code; they cannot disable the macro boundary’s
argument and result checks. A strict data argument must have a checked TypeScript
type, including the `const` declarations that supply its value. If a suppressed
missing type leaves an entire conditional uncheckable, the driver rejects it
even if its selected branch is a literal. An explicitly authored `any` keeps
its ordinary TypeScript meaning.

A `.tmacro` can import a synchronous, named-export ESM build helper. Before any
initializer in that demanded dependency graph runs, mprog checks the exact ordinary
modules and their static imports without evaluating them. Node then loads the real
modules, with native live bindings, cycles and exceptions. Local TypeScript helpers
run their checked JavaScript emit, including through directory symlinks. If Node
would collapse two different TypeScript sources into one module, use one import
path or enable `preserveSymlinks` in TypeScript and `--preserve-symlinks` in Node.
Native `rewriteRelativeImportExtensions` works for local helper edges; one emitted
specifier cannot identify two different checked modules. Rewriting external
executable edges is not supported by this profile.
For a package selected by custom conditions, start Node with the same conditions
as the TypeScript project. CommonJS, default exports, top-level `await`, dynamic
`import()` and `require()` in these helpers aren’t supported.

### Inspecting and inserting types

`getTypeArg<T>()` reflects the type TypeScript chose at this call, including inference.
Use `t.name` for display, `t.fields` to inspect properties, and `~{t}` in a type position
to emit a **checked reference** to that type. For example, `~{t}[]` groups the element
type correctly even when it is a union. A named property can use its parent's indexed
access (`(typeof model)["row"]`) when the property's own type is private.

Inspection does not require a printable name. Insertion does require proof in the
caller's scope. For a union or intersection member, or a field without a string key,
closed primitive types work directly. Otherwise, a native declaration must distinguish
it from its siblings: enumeration order and a matching display name are not proof.
If a hole cannot be reified, give the macro an accessible caller type rather than
pasting the display string.

For the [example validator](examples/validator/macros.tmacro)'s simple `Person`
type name, you can allocate a hygienic function name before constructing its quote:

```ts
const name = Reflect.freshIdentifier("validate" + target.name);
```

Use `function ~{name}(input: unknown): asserts input is ~{target}[]` as the
header of the existing quoted function, keeping its complete validation body.
A string alone is data, not a binding. Reuse the identifier token if you need
to refer to that binding. Reflected display names are not always valid
identifiers: supply a valid, non-keyword hint. Hygiene may also change the
emitted spelling (for example, `validatePerson$macro1`).

## Development

The compiler lives in `src/`. [`types/meta.d.ts`](types/meta.d.ts) declares the `mprog.ts/meta` API. Run `npm run check:example` to build the mapper and type-check the [validator](examples/validator/main.ts) with native TypeScript. To edit it, open the **repository root**, not just `examples/validator/`, so the mapper is inside the workspace. Choose the [Helix setup](editors/helix/README.md) or [VS Code setup](editors/vscode/README.md).

In a type position, TypeScript may suggest `$mprog$…` members on a macro name. Hovering a macro call can also show one alongside the signature for that stage. These are editor-only types, not runtime properties or public API. The stock editor may accept an explicit type reference, but `mprog check` and `mprog build` reject it.

| Command | What it checks |
| --- | --- |
| `npm run lint` | Read-only Biome gate: formatting, lint rules and import order. Warnings fail CI. |
| `npm run format` / `npm run fix` | Format in place, or format plus apply Biome’s safe fixes. |
| `npm test` | Strict project check, compiled output and all serial source/CLI/native-editor and conformance tests. |
| `npm run test:conformance` | The nested language and package contract fixtures, without the larger regression suite. |
| `npm run test:pack` | A real tarball installed in an unrelated path with spaces, with no dev dependencies or source-tree links. Runs the installed compiler's mapper, checks the public types, builds using the installed CLI, then executes the result. |
| `npm run demo` | The validator example end to end. |

JavaScript, TypeScript, JSON and YAML use two spaces and a 100-column line width. [Biome’s rules](https://github.com/tuta-amb/mprog.ts/blob/main/biome.jsonc) apply to tests, build scripts, declarations and editor code too. The custom `.tmacro` syntax is checked by mprog and the native TypeScript tools, not reformatted as ordinary TypeScript. npm owns the generated lockfile.

The package build replaces the repository’s generated `dist/` only after TypeScript compiles successfully. Keep hand-written files elsewhere. An unmarked pre-existing `dist/` is preserved at the path printed by the build; a symlink at `dist/` is refused. This does not change the application CLI’s output directory.

The project profile does not implement every monorepo build mode, reflection cannot name every type, and third-party builders are not sandboxed. The [architecture](docs/design/architecture.md) explains the intended boundaries; the complete public language is in the [specification](docs/SPEC.md).

Released into the public domain under the [Unlicense](LICENSE).
