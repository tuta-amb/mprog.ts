/** Narrow ordinary conditional-package profile. The native TypeScript caller
 * has already checked the mapped declaration; only Node proves which package
 * and executable an actual ESM import will select. No module is evaluated. */
import { realpathSync, statSync } from "node:fs";
import { findPackageJSON, registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const nativeImportConditions = new Set(["node", "import", "module-sync", "node-addons"]);

/** Observe the conditions on the actual ESM resolution from this importer,
 * without guessing flags from NODE_OPTIONS or changing loader conditions.
 * Node caches a resolution by specifier and importer: overriding conditions in
 * a scoped hook can poison later native resolution even after deregistration.
 * This hook is purely observational and forwards the untouched context. */
export function observeImportConditions(
  specifier: string,
  importer: string,
  expectedUrl: string,
  at: string,
) {
  function fail(reason: string): never {
    throw new Error(`${at}: native ESM import: ${reason}`);
  }
  const parent = pathToFileURL(importer);
  let observed: { conditions: readonly string[]; format: string | null | undefined } | undefined;
  const hooks = registerHooks({
    resolve(spec, context, nextResolve) {
      const selected = spec === specifier && String(context.parentURL) === parent.href;
      if (selected) {
        // Node can return the URL of a not-yet-existing output by recovering
        // its native ERR_MODULE_NOT_FOUND. The resolver's incoming conditions
        // still apply. That URL alone is never proof of bytes or format.
        observed = { conditions: [...context.conditions], format: undefined };
      }
      const result = nextResolve(spec, context);
      if (selected && observed) {
        observed.format = result.format;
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
  if (url !== expectedUrl) {
    return fail("Node selected a different executable identity");
  }
  if (!observed.conditions.includes("node") || !observed.conditions.includes("import")) {
    return fail("Node did not use its native ESM import conditions");
  }
  return observed;
}

/** A transported bare package requires exact custom-label agreement in
 * addition to the declaration ownership check under Node's intrinsic labels. */
export function verifyImportConditions(
  specifier: string,
  importer: string,
  expectedUrl: string,
  customConditions: readonly string[],
  at: string,
  verifyOwner?: (conditions: readonly string[]) => void,
): string | null | undefined {
  const observed = observeImportConditions(specifier, importer, expectedUrl, at);
  const actual = new Set(observed.conditions);
  const configured = new Set(customConditions);
  if (
    customConditions.some((condition) => !actual.has(condition)) ||
    observed.conditions.some(
      (condition) => !nativeImportConditions.has(condition) && !configured.has(condition),
    )
  ) {
    throw new Error(
      `${at}: native ESM import: native Node runtime conditions do not match the configured custom condition profile (Node: ${[...actual].sort().join(", ")}; config: ${[...configured].sort().join(", ")})`,
    );
  }
  verifyOwner?.(observed.conditions);
  return observed.format;
}

/** A mapped signature admits an ordinary value only with an existing ESM
 * implementation in the exact named package. Transported ordinary declarations
 * and prospective local products use the condition witness independently. */
export function verifyConditionalResolution(
  specifier: string,
  importer: string,
  expectedUrl: string,
  declaration: string,
  customConditions: readonly string[],
  at: string,
  verifyOwner?: (conditions: readonly string[]) => void,
): string {
  function fail(reason: string): never {
    throw new Error(`${at}: ordinary conditional package: ${reason}`);
  }
  const format = verifyImportConditions(
    specifier,
    importer,
    expectedUrl,
    customConditions,
    at,
    verifyOwner,
  );
  const parsed = new URL(expectedUrl);
  if (
    parsed.protocol !== "file:" ||
    parsed.search ||
    parsed.hash ||
    !/\.m?js$/u.test(parsed.pathname)
  ) {
    return fail("the native executable is not an ordinary ESM JavaScript file");
  }
  const file = fileURLToPath(parsed);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return fail("the native executable is missing or not a regular file");
  }
  if (format !== "module") {
    return fail("the native executable is not an ordinary ESM JavaScript file");
  }
  // Node identifies the named package and the actual physical declaration and
  // executable scopes. A path alias or a distinct installed copy is not the
  // same package. The first profile requires both files in one package scope.
  const named = findPackageJSON(specifier, pathToFileURL(importer));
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
