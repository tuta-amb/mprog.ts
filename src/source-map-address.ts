import { basename, dirname, isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ScriptKind } from "typescript/ast";
import type { Project } from "typescript/sync";
import { emitsSourceMaps } from "./source-map-provenance.ts";

export function mapError(file: string, reason: string): never {
  throw new Error(`${file}: source map: ${reason}.`);
}

const scheme = /^[a-z][a-z\d+.-]*:/iu;
const slashes = (path: string) => path.split(sep).join("/");
const encodedPath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

function localAbsolute(value: string) {
  return isAbsolute(value) || win32.isAbsolute(value) || /^file:/iu.test(value);
}

/** Compare local routes as prospective filesystem names without opening them.
 * URL serializations may differ (e.g. ~ vs %7E). A query, fragment, invalid
 * escape or encoded separator is not another spelling of a local filename. */
function mapHref(url: URL): string {
  if (url.protocol === "file:" && !url.search && !url.hash) {
    try {
      return pathToFileURL(fileURLToPath(url)).href;
    } catch {
      // An invalid raw native label can still be encoded as literal path text.
    }
  }
  return url.href;
}

/** TS 7.1.2's hosted map emitter panics instead of returning a diagnostic
 * when it joins a relative source filename containing # or ? to its mapRoot.
 * Guard only an actual map emit, on the selected native program; the config's
 * own folder, authored declaration inputs and detached builders are not routes. */
export function hostedMapDelimiter(
  project: Project,
  owners?: readonly string[],
  kind: "js" | "declaration" = "js",
): string | undefined {
  const options = project.parsedCommandLine.options;
  const map = kind === "js" ? options.sourceMap : options.declarationMap;
  if (!/^https?:\/\//iu.test(options.mapRoot ?? "") || !(owners ? map : emitsSourceMaps(options))) {
    return;
  }
  const root = options.rootDir ?? project.currentDirectory;
  for (const file of owners ?? project.program.getSourceFileNames()) {
    if (!/[?#]/u.test(relative(root, file))) {
      continue;
    }
    const source = project.program.getSourceFile(file);
    if (
      source &&
      !source.isDeclarationFile &&
      !source.canonicalSourceFileName &&
      !project.program.getSourceFileMetadata(file)?.isFromExternalLibrary &&
      [ScriptKind.TS, ScriptKind.TSX, ScriptKind.JS, ScriptKind.JSX].includes(source.scriptKind)
    ) {
      return file;
    }
  }
}

/** A selected emit query really emits, independently of the project emit mode. */
export function guardHostedMapRoute(
  project: Project,
  owners?: readonly string[],
  kind: "js" | "declaration" = "js",
): void {
  const file = hostedMapDelimiter(project, owners, kind);
  if (file) {
    mapError(
      file,
      "TypeScript cannot emit this filename under a hosted mapRoot; use a local mapRoot or rename the source path containing '#' or '?'",
    );
  }
}

/** TypeScript writes a sibling product even when mapRoot routes its debugger
 * address elsewhere. Its trailer percent-escapes '%' but can leave '#' and
 * '?' in filenames. Correct those literals, not similarly named files. */
export function externalMapURL(product: string, native: string, mapRoot?: string) {
  const file = `${basename(product)}.map`;
  const last = native.lastIndexOf("/") + 1;
  const prefix = native.slice(0, last);
  const tail = native.slice(last);
  if (tail !== encodeURI(file) && tail !== encodeURIComponent(file)) {
    mapError(product, "the native terminal trailer does not name its emitted map");
  }
  if (localAbsolute(prefix) || /[?#]/u.test(prefix)) {
    mapError(product, "the native map route is not a portable, unambiguous URL");
  }
  const reference = prefix + tail.replaceAll("#", "%23").replaceAll("?", "%3F");
  const url = new URL(reference, pathToFileURL(product));
  if (
    !["file:", "https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (!mapRoot && mapHref(url) !== pathToFileURL(`${product}.map`).href)
  ) {
    mapError(product, "the terminal map route disagrees with its native product");
  }
  return { url, reference };
}

export interface SourceAddress {
  readonly base: URL;
  readonly target: URL;
  readonly label: string;
  readonly rawLocal: boolean;
}

function resolveLabel(base: URL, label: string, rawLocal: boolean): URL {
  return rawLocal ? pathToFileURL(resolve(fileURLToPath(base), label)) : new URL(label, base);
}

/** A local declaration map serves TypeScript's filesystem navigation. A JS
 * map serves a debugger's URL algorithm. Literal # and % distinguish them. */
export function sourceAddress(
  owner: string,
  mapURL: URL,
  sourceRoot: string | undefined,
  label: string,
  declaration: boolean,
): SourceAddress {
  // A leading slash on an explicitly hosted map routes to that web origin;
  // on a local map it would publish an absolute filesystem path.
  const hostedRoot = mapURL.protocol !== "file:" && sourceRoot?.startsWith("/");
  if (
    !label ||
    localAbsolute(label) ||
    scheme.test(label) ||
    (!hostedRoot && localAbsolute(sourceRoot ?? "")) ||
    label.includes("\\") ||
    label.includes("\0") ||
    sourceRoot?.includes("\\") ||
    sourceRoot?.includes("\0")
  ) {
    mapError(
      owner,
      "absolute machine paths or nonportable native source labels cannot be published",
    );
  }
  const root = sourceRoot || "./";
  const rawLocal = declaration && mapURL.protocol === "file:" && !scheme.test(root);
  let base = new URL(root.endsWith("/") ? root : `${root}/`, mapURL);
  if (rawLocal) {
    base = pathToFileURL(resolve(dirname(fileURLToPath(mapURL)), root) + sep);
  }
  if (
    !["file:", "https:", "http:"].includes(base.protocol) ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  ) {
    mapError(owner, "the native source root is not an unambiguous portable address");
  }
  if (!sourceRoot && base.protocol === "file:") {
    // Bind raw native source spelling to the actual physical producer, never
    // URL-decode a filename into a space/hash/percent-named sibling.
    if (relative(resolve(fileURLToPath(base), label), owner) !== "") {
      mapError(owner, "the native source label does not identify its producer");
    }
  } else if (!slashes(owner).endsWith(`/${label.replace(/^\.\//u, "")}`)) {
    mapError(owner, "the routed native source label does not identify its producer");
  }
  // HTTP servers need not equate e.g. @ or + with %40 or %2B. Let URL
  // serialize the path itself; quote literal URL delimiters/escapes and
  // whitespace or controls the parser could trim or discard.
  const reference =
    base.protocol === "file:"
      ? encodedPath(label)
      : label.replace(/[%#? \p{Cc}]/gu, encodeURIComponent);
  const expected = rawLocal ? resolveLabel(base, label, true) : new URL(reference, base);
  const raw = resolveLabel(base, label, rawLocal);
  const target = new URL(mapHref(expected));
  return {
    base,
    label: mapHref(raw) === target.href ? label : reference,
    target,
    rawLocal,
  };
}

/** No filesystem reads or remote lookup: the donor's own native map supplies
 * its logical target. Rebase only when the resolution round trip proves it. */
export function rebaseSource(
  owner: string,
  recipient: SourceAddress,
  target: URL,
  preferred?: string,
): string {
  const { base, rawLocal } = recipient;
  if (preferred && mapHref(resolveLabel(base, preferred, rawLocal)) === target.href) {
    return preferred;
  }
  if (
    base.protocol !== target.protocol ||
    base.host !== target.host ||
    target.search ||
    target.hash
  ) {
    mapError(owner, "the foreign native source has an incompatible root");
  }
  let result: string;
  if (base.protocol === "file:") {
    const local = slashes(relative(fileURLToPath(base), fileURLToPath(target)));
    result = rawLocal ? local : encodedPath(local);
  } else {
    result = posix.relative(base.pathname, target.pathname);
  }
  if (
    !result ||
    localAbsolute(result) ||
    scheme.test(result) ||
    mapHref(resolveLabel(base, result, rawLocal)) !== target.href
  ) {
    mapError(owner, "the foreign source cannot be rebased portably");
  }
  return result;
}
