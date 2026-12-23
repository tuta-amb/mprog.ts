/** Narrow ordinary conditional-package profile. The native TypeScript caller
 * has already checked the mapped declaration; only Node proves which package
 * and executable an actual ESM import will select. No module is evaluated. */
import { realpathSync, statSync } from "node:fs";
import { findPackageJSON, registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const nativeImportConditions = new Set(["node", "import", "module-sync", "node-addons"]);

/** Compare the native runtime condition profile with the selected config's
 * customConditions. Require an exact custom set, not a guessed interpretation
 * of NODE_OPTIONS or another resolution under altered hook conditions.
 *
 * Node caches a resolution by specifier and importer: overriding conditions in
 * a scoped hook can poison later native resolution even after deregistration.
 * This hook is purely observational and forwards the untouched context. */
export function verifyConditionalResolution(
  specifier: string,
  importer: string,
  expectedUrl: string,
  declaration: string,
  customConditions: readonly string[],
  at: string,
): string {
  function fail(reason: string): never {
    throw new Error(`${at}: ordinary conditional package: ${reason}`);
  }
  const parent = pathToFileURL(importer);
  let observed: { conditions: readonly string[]; format: string | null | undefined } | undefined;
  const hooks = registerHooks({
    resolve(spec, context, nextResolve) {
      const result = nextResolve(spec, context);
      if (spec === specifier && String(context.parentURL) === parent.href) {
        observed = { conditions: [...context.conditions], format: result.format };
      }
      return result;
    },
  });
  let url: string;
  try {
    url = import.meta.resolve(specifier, parent);
  } catch (error) {
    return fail(`Node cannot resolve the executable from ${importer}: ${String(error)}`);
  } finally {
    hooks.deregister();
  }
  if (!observed) {
    return fail(
      "Node did not resolve the supplied parent URL under the observable native import profile",
    );
  }
  const actual = new Set(observed.conditions);
  const configured = new Set(customConditions);
  if (
    !actual.has("node") ||
    !actual.has("import") ||
    customConditions.some((condition) => !actual.has(condition)) ||
    observed.conditions.some(
      (condition) => !nativeImportConditions.has(condition) && !configured.has(condition),
    )
  ) {
    return fail(
      `native Node runtime conditions do not match the configured custom condition profile (Node: ${[...actual].sort().join(", ")}; config: ${[...configured].sort().join(", ")})`,
    );
  }
  if (url !== expectedUrl) {
    return fail("Node selected a different executable identity");
  }
  const parsed = new URL(url);
  if (
    parsed.protocol !== "file:" ||
    parsed.search ||
    parsed.hash ||
    !/\.m?js$/u.test(parsed.pathname) ||
    observed.format !== "module"
  ) {
    return fail("the native executable is not an ordinary ESM JavaScript file");
  }
  const file = fileURLToPath(parsed);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return fail("the native executable is missing or not a regular file");
  }
  // Node identifies the named package and the actual physical declaration and
  // executable scopes. A path alias or a distinct installed copy is not the
  // same package. The first profile requires both files in one package scope.
  const named = findPackageJSON(specifier, parent);
  const typed = findPackageJSON(pathToFileURL(realpathSync.native(declaration)));
  const executable = findPackageJSON(pathToFileURL(realpathSync.native(file)));
  if (
    !named ||
    !typed ||
    !executable ||
    realpathSync.native(named) !== realpathSync.native(typed) ||
    realpathSync.native(named) !== realpathSync.native(executable)
  ) {
    return fail("the type owner and executable do not belong to the same physical package");
  }
  return named;
}
