import { basename, dirname, isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function mapError(file: string, reason: string): never {
  throw new Error(`${file}: source map: ${reason}.`);
}

const scheme = /^[a-z][a-z\d+.-]*:/iu;
const slashes = (path: string) => path.split(sep).join("/");
const encodedPath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

function localAbsolute(value: string) {
  return isAbsolute(value) || win32.isAbsolute(value) || /^file:/iu.test(value);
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
    (!mapRoot && url.href !== pathToFileURL(`${product}.map`).href)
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
  const expected = rawLocal ? resolveLabel(base, label, true) : new URL(encodedPath(label), base);
  const raw = resolveLabel(base, label, rawLocal);
  return {
    base,
    label: raw.href === expected.href ? label : encodedPath(label),
    target: expected,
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
  if (preferred && resolveLabel(base, preferred, rawLocal).href === target.href) {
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
  const result = rawLocal
    ? slashes(relative(fileURLToPath(base), fileURLToPath(target)))
    : posix.relative(base.pathname, target.pathname);
  if (
    !result ||
    localAbsolute(result) ||
    scheme.test(result) ||
    resolveLabel(base, result, rawLocal).href !== target.href
  ) {
    mapError(owner, "the foreign source cannot be rebased portably");
  }
  return result;
}
